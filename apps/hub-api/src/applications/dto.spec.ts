import { CreateAppSchema, EnvRecordSchema, SetEnvSchema, SetAutoDeploySchema, SetImageUpdateCheckSchema, SetContainerPortSchema, SetDeploySettingsSchema, SetExtraPortsSchema, SetBasicAuthSchema, SetBuildSchema, SetConfigMountContentSchema, SetContainerCommandSchema, SetCredentialsSchema, SetDeployHooksSchema, SetDomainOptionsSchema, SetExtraDomainsSchema, SetHealthCheckSchema, SetLimitsSchema, SetRedirectsSchema, SetNetworksSchema, SetRestartPolicySchema, SetServiceDomainsSchema, SetSourceSchema, SetWatchPathsSchema } from "./dto";

describe("SetDeploySettingsSchema — post-cutover soak", () => {
  it("accepts a soak window in 0..600 (0 = off), on its own or with other fields", () => {
    expect(SetDeploySettingsSchema.safeParse({ postCutoverSoakSec: 0 }).success).toBe(true);
    expect(SetDeploySettingsSchema.safeParse({ postCutoverSoakSec: 600 }).success).toBe(true);
    expect(SetDeploySettingsSchema.safeParse({ deployStrategy: "ROLLING", postCutoverSoakSec: 60 }).success).toBe(true);
  });
  it("rejects a negative window, over the 600s cap, or a non-integer", () => {
    expect(SetDeploySettingsSchema.safeParse({ postCutoverSoakSec: -1 }).success).toBe(false);
    expect(SetDeploySettingsSchema.safeParse({ postCutoverSoakSec: 601 }).success).toBe(false);
    expect(SetDeploySettingsSchema.safeParse({ postCutoverSoakSec: 1.5 }).success).toBe(false);
  });
});

describe("SetCredentialsSchema — registry login", () => {
  const ok = (registry: unknown) => SetCredentialsSchema.safeParse({ registry }).success;
  it("is a team registry, a login written by hand, or null to remove it", () => {
    for (const good of [{ registryId: "r1" }, { user: "u", token: "t" }, { url: "ghcr.io", user: "u", token: "t" }, null]) expect(ok(good)).toBe(true);
    for (const bad of [{}, { registryId: "" }, { user: "u" }, { user: "u", token: "" }, "r1"]) expect(ok(bad)).toBe(false);
  });
});

describe("SetDomainOptionsSchema — ipAllowlist", () => {
  const ok = (ipAllowlist: unknown[]) => SetDomainOptionsSchema.safeParse({ ipAllowlist });
  it("accepts IPv4/IPv6 addresses + CIDRs and an empty array (clear)", () => {
    expect(ok(["1.2.3.4", "10.0.0.0/8", "2001:db8::/32", "::1"]).success).toBe(true);
    expect(ok([]).success).toBe(true);
  });
  it("rejects bad addresses, out-of-range prefixes, junk and over-cap", () => {
    expect(ok(["999.1.1.1"]).success).toBe(false);
    expect(ok(["10.0.0.0/33"]).success).toBe(false); // v4 prefix > 32
    expect(ok(["2001:db8::/129"]).success).toBe(false); // v6 prefix > 128
    expect(ok(["10.0.0.0/8/9"]).success).toBe(false); // double slash
    expect(ok(["not-an-ip"]).success).toBe(false);
    expect(ok(["10.0.0.0; rm -rf"]).success).toBe(false);
    expect(ok(Array.from({ length: 51 }, () => "1.2.3.4")).success).toBe(false); // > 50
  });
  it("still requires at least one option field", () => {
    expect(SetDomainOptionsSchema.safeParse({}).success).toBe(false);
  });
});

describe("SetHealthCheckSchema — tunable timings", () => {
  it("accepts timing knobs + expectedStatus (and null to reset)", () => {
    expect(SetHealthCheckSchema.safeParse({ type: "HTTP", interval: 15, timeout: 8, retries: 40, startPeriod: 120, expectedStatus: 200 }).success).toBe(true);
    expect(SetHealthCheckSchema.safeParse({ interval: null, retries: null, startPeriod: null, expectedStatus: null }).success).toBe(true);
  });
  it("rejects out-of-range timings and a non-HTTP status", () => {
    expect(SetHealthCheckSchema.safeParse({ interval: 0 }).success).toBe(false);
    expect(SetHealthCheckSchema.safeParse({ retries: 101 }).success).toBe(false);
    expect(SetHealthCheckSchema.safeParse({ startPeriod: 99999 }).success).toBe(false);
    expect(SetHealthCheckSchema.safeParse({ expectedStatus: 99 }).success).toBe(false);
    expect(SetHealthCheckSchema.safeParse({ expectedStatus: 600 }).success).toBe(false);
  });
});

describe("SetBasicAuthSchema — HTTP basic auth users", () => {
  const ok = (users: unknown[]) => SetBasicAuthSchema.safeParse({ users });
  it("accepts users and an empty array (clear)", () => {
    expect(ok([{ user: "admin", password: "s3cret!" }]).success).toBe(true);
    expect(ok([]).success).toBe(true);
  });
  it("rejects a username with : or , (htpasswd separators), bad chars, dup users, newline password, over-cap", () => {
    expect(ok([{ user: "a:b", password: "x" }]).success).toBe(false); // colon
    expect(ok([{ user: "a,b", password: "x" }]).success).toBe(false); // comma
    expect(ok([{ user: "a b", password: "x" }]).success).toBe(false); // space
    expect(ok([{ user: "u", password: "a\nb" }]).success).toBe(false); // newline password
    expect(ok([{ user: "u", password: "" }]).success).toBe(false); // empty password
    expect(ok([{ user: "u", password: "x" }, { user: "u", password: "y" }]).success).toBe(false); // dup
    expect(ok(Array.from({ length: 21 }, (_, i) => ({ user: `u${i}`, password: "x" }))).success).toBe(false); // > 20
    expect(SetBasicAuthSchema.safeParse({ users: [{ user: "u", password: "x", foo: 1 }] }).success).toBe(false); // strict row
  });
});

describe("SetRedirectsSchema — custom Traefik redirect rules", () => {
  const ok = (redirects: unknown[]) => SetRedirectsSchema.safeParse({ redirects });
  it("accepts rules (incl. $ anchors + capture refs) and an empty array (clear)", () => {
    expect(ok([{ regex: "^https://x\\.com/old$", replacement: "https://x.com/new/${1}", permanent: true }]).success).toBe(true);
    expect(ok([{ regex: "^/a", replacement: "/b", permanent: false }]).success).toBe(true);
    expect(ok([]).success).toBe(true);
  });
  it("rejects empty strings, CR/LF/NUL, over-length, missing permanent, over-cap, extra keys", () => {
    expect(ok([{ regex: "", replacement: "/b", permanent: true }]).success).toBe(false); // empty regex
    expect(ok([{ regex: "/a", replacement: "", permanent: true }]).success).toBe(false); // empty replacement
    expect(ok([{ regex: "a\nb", replacement: "/b", permanent: true }]).success).toBe(false); // newline regex
    expect(ok([{ regex: "/a", replacement: "b\r", permanent: true }]).success).toBe(false); // CR replacement
    expect(ok([{ regex: "/a", replacement: "b\0c", permanent: true }]).success).toBe(false); // NUL replacement
    expect(ok([{ regex: "a".repeat(1025), replacement: "/b", permanent: true }]).success).toBe(false); // > 1024
    expect(ok([{ regex: "/a", replacement: "/b" }]).success).toBe(false); // missing permanent
    expect(ok(Array.from({ length: 21 }, () => ({ regex: "/a", replacement: "/b", permanent: true }))).success).toBe(false); // > 20
    expect(SetRedirectsSchema.safeParse({ redirects: [{ regex: "/a", replacement: "/b", permanent: true, foo: 1 }] }).success).toBe(false); // strict row
    expect(SetRedirectsSchema.safeParse({ redirects: [], foo: 1 }).success).toBe(false); // strict outer
  });
});

describe("SetRestartPolicySchema — Docker restart policy", () => {
  it("accepts the four Docker policies and null (clear to default)", () => {
    for (const p of ["no", "always", "unless-stopped", "on-failure"]) {
      expect(SetRestartPolicySchema.safeParse({ restartPolicy: p }).success).toBe(true);
    }
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: null }).success).toBe(true);
  });
  it("rejects unknown policies, missing field, extra keys", () => {
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "on-failure:3" }).success).toBe(false); // the retry count is the separate maxRetries field, never the "on-failure:N" string
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "whenever" }).success).toBe(false);
    expect(SetRestartPolicySchema.safeParse({}).success).toBe(false); // field required (null to clear)
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "always", foo: 1 }).success).toBe(false); // strict
  });
});

describe("SetExtraPortsSchema", () => {
  const ok = (ports: unknown[]) => SetExtraPortsSchema.safeParse({ ports }).success;
  it("accepts tcp/udp maps (protocol defaults to tcp) and an empty array", () => {
    expect(ok([{ hostPort: 9090, containerPort: 9090 }])).toBe(true); // protocol defaulted
    expect(ok([{ hostPort: 5353, containerPort: 53, protocol: "udp" }])).toBe(true);
    expect(ok([])).toBe(true);
    // same host port on different protocols is allowed (tcp + udp)
    expect(ok([{ hostPort: 80, containerPort: 80, protocol: "tcp" }, { hostPort: 80, containerPort: 80, protocol: "udp" }])).toBe(true);
  });
  it("rejects out-of-range ports, bad protocol, duplicate host-port+protocol, over-cap, extra keys", () => {
    expect(ok([{ hostPort: 0, containerPort: 80 }])).toBe(false);
    expect(ok([{ hostPort: 80, containerPort: 70000 }])).toBe(false);
    expect(ok([{ hostPort: 80, containerPort: 80, protocol: "sctp" }])).toBe(false);
    expect(ok([{ hostPort: 80, containerPort: 80, protocol: "tcp" }, { hostPort: 80, containerPort: 81, protocol: "tcp" }])).toBe(false); // dup host:tcp
    expect(ok(Array.from({ length: 21 }, (_, i) => ({ hostPort: 2000 + i, containerPort: 80 })))).toBe(false);
    expect(SetExtraPortsSchema.safeParse({ ports: [{ hostPort: 80, containerPort: 80, foo: 1 }] }).success).toBe(false);
  });
});

describe("SetContainerPortSchema", () => {
  const ok = (containerPort: unknown) => SetContainerPortSchema.safeParse({ containerPort }).success;
  it("accepts an integer port in 1..65535", () => {
    expect(ok(1)).toBe(true);
    expect(ok(80)).toBe(true);
    expect(ok(3000)).toBe(true);
    expect(ok(65535)).toBe(true);
  });
  it("rejects out-of-range, non-integer, non-number, missing and extra keys", () => {
    expect(ok(0)).toBe(false);
    expect(ok(65536)).toBe(false);
    expect(ok(3000.5)).toBe(false);
    expect(ok("80")).toBe(false);
    expect(SetContainerPortSchema.safeParse({}).success).toBe(false);
    expect(SetContainerPortSchema.safeParse({ containerPort: 80, foo: 1 }).success).toBe(false);
  });
});

describe("SetAutoDeploySchema", () => {
  it("accepts {enabled: boolean} and rejects junk/extra keys", () => {
    expect(SetAutoDeploySchema.safeParse({ enabled: true }).success).toBe(true);
    expect(SetAutoDeploySchema.safeParse({ enabled: false }).success).toBe(true);
    expect(SetAutoDeploySchema.safeParse({}).success).toBe(false);
    expect(SetAutoDeploySchema.safeParse({ enabled: "yes" }).success).toBe(false);
    expect(SetAutoDeploySchema.safeParse({ enabled: true, foo: 1 }).success).toBe(false);
  });
});

describe("SetWatchPathsSchema — monorepo deploy-trigger globs", () => {
  const ok = (watchPaths: unknown[]) => SetWatchPathsSchema.safeParse({ watchPaths });
  it("accepts glob patterns incl. negation + braces, and an empty array (clear)", () => {
    expect(ok(["apps/api/**", "!**/*.md", "packages/*/src/**", "src/**/*.{ts,tsx}"]).success).toBe(true);
    expect(ok([]).success).toBe(true);
  });
  it("rejects whitespace / shell metachars / newlines / over-length / too many / unknown keys", () => {
    expect(ok(["apps api/**"]).success).toBe(false); // space
    expect(ok(["apps/$(evil)/**"]).success).toBe(false); // $()
    expect(ok(["apps/**;rm -rf"]).success).toBe(false); // ; and space
    expect(ok(["a\n b"]).success).toBe(false); // newline
    expect(ok([""]).success).toBe(false); // empty pattern
    expect(ok(["a".repeat(257)]).success).toBe(false); // too long
    expect(ok(Array.from({ length: 51 }, () => "a/**")).success).toBe(false); // > 50
    expect(SetWatchPathsSchema.safeParse({ watchPaths: ["a/**"], foo: 1 }).success).toBe(false); // strict
  });
});

describe("CreateAppSchema — COMPOSE source (pasted vs git)", () => {
  const compose = (over: Record<string, unknown>) =>
    CreateAppSchema.safeParse({ name: "x", serverId: "s1", source: "COMPOSE", ...over });

  it("accepts a pasted compose (composeFile) and a git compose (gitUrl [+ composePath])", () => {
    expect(compose({ composeFile: "services: {}" }).success).toBe(true);
    expect(compose({ gitUrl: "https://github.com/u/r.git" }).success).toBe(true); // composePath defaulted server-side
    expect(compose({ gitUrl: "https://github.com/u/r.git", composePath: "deploy/docker-compose.yml" }).success).toBe(true);
    expect(compose({ gitUrl: "git@github.com:u/r.git", composePath: "stack.yaml" }).success).toBe(true);
  });

  it("requires exactly one of composeFile / gitUrl for a COMPOSE app", () => {
    expect(compose({}).success).toBe(false); // neither
    expect(compose({ composeFile: "services: {}", gitUrl: "https://github.com/u/r.git" }).success).toBe(false); // both
  });

  it("rejects a non-YAML or traversing composePath, and composePath without git", () => {
    expect(compose({ gitUrl: "https://github.com/u/r.git", composePath: "Dockerfile" }).success).toBe(false); // not .yml/.yaml
    expect(compose({ gitUrl: "https://github.com/u/r.git", composePath: "../escape.yml" }).success).toBe(false); // traversal
    expect(compose({ gitUrl: "https://github.com/u/r.git", composePath: "/abs/docker-compose.yml" }).success).toBe(false); // absolute
    // composePath only valid for a COMPOSE app sourced from git
    expect(CreateAppSchema.safeParse({ name: "x", serverId: "s1", source: "GIT", gitUrl: "https://github.com/u/r.git", composePath: "docker-compose.yml" }).success).toBe(false);
    expect(compose({ composeFile: "services: {}", composePath: "docker-compose.yml" }).success).toBe(false); // pasted + path
  });
});

describe("SetServiceDomainsSchema — per-service compose domains", () => {
  const ok = (domains: unknown[]) => SetServiceDomainsSchema.safeParse({ domains });
  it("accepts {service,hostname,port} rows and normalizes the host", () => {
    const r = ok([{ service: "api", hostname: "API.example.com.", port: 4000 }]);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.domains[0].hostname).toBe("api.example.com");
    expect(ok([]).success).toBe(true);
  });
  it("rejects bad service names, ports, IP hosts, dup hosts, over-cap, unknown keys", () => {
    expect(ok([{ service: "a b", hostname: "x.com", port: 80 }]).success).toBe(false); // space in service
    expect(ok([{ service: "api", hostname: "x.com", port: 0 }]).success).toBe(false); // port range
    expect(ok([{ service: "api", hostname: "1.2.3.4", port: 80 }]).success).toBe(false); // IP literal
    expect(ok([{ service: "a", hostname: "x.com", port: 80 }, { service: "b", hostname: "x.com", port: 81 }]).success).toBe(false); // dup host
    expect(ok(Array.from({ length: 21 }, (_, i) => ({ service: "s", hostname: `h${i}.com`, port: 80 }))).success).toBe(false); // >20
    expect(SetServiceDomainsSchema.safeParse({ domains: [{ service: "api", hostname: "x.com", port: 80, foo: 1 }] }).success).toBe(false); // strict row
  });
});

describe("SetExtraDomainsSchema — multi-domain aliases", () => {
  const ok = (domains: string[]) => SetExtraDomainsSchema.safeParse({ domains });
  it("accepts valid hostnames and normalizes case + trailing dot", () => {
    const r = ok(["Www.Example.com.", "app.example.net"]);
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.domains).toEqual(["www.example.com", "app.example.net"]);
    expect(ok([]).success).toBe(true); // clearing is valid
  });
  it("rejects IP literals, duplicates, over-cap, over-long labels, and injection shapes", () => {
    expect(ok(["1.2.3.4"]).success).toBe(false); // all-digit TLD → not a hostname
    expect(ok(["a.com", "A.COM"]).success).toBe(false); // duplicate after normalization
    expect(ok(Array.from({ length: 11 }, (_, i) => `a${i}.com`)).success).toBe(false); // > 10
    expect(ok([`${"a".repeat(64)}.com`]).success).toBe(false); // label > 63
    expect(ok(["a b.com"]).success).toBe(false);
    expect(ok(["a`.com"]).success).toBe(false); // backtick (Traefik rule injection)
    expect(ok(["*.example.com"]).success).toBe(false); // wildcard
    expect(SetExtraDomainsSchema.safeParse({ domains: ["a.com"], foo: 1 }).success).toBe(false); // strict
  });
});

describe("SetLimitsSchema — resource reservations", () => {
  it("accepts a reservation at or below the limit", () => {
    expect(() => SetLimitsSchema.parse({ memoryMb: 512, reserveMemoryMb: 256 })).not.toThrow();
    expect(() => SetLimitsSchema.parse({ cpus: 2, reserveCpus: 1 })).not.toThrow();
  });

  it("rejects a reservation above the limit when both are sent together", () => {
    expect(() => SetLimitsSchema.parse({ memoryMb: 256, reserveMemoryMb: 512 })).toThrow();
    expect(() => SetLimitsSchema.parse({ cpus: 1, reserveCpus: 2 })).toThrow();
  });

  it("accepts a reservation alone (no limit to cross-check against)", () => {
    expect(() => SetLimitsSchema.parse({ reserveMemoryMb: 512 })).not.toThrow();
    expect(() => SetLimitsSchema.parse({ reserveCpus: 4 })).not.toThrow();
  });
});

describe("SetLimitsSchema — extra limits (swap, pids, shm, cpu shares, cpuset)", () => {
  const ok = (v: unknown) => SetLimitsSchema.safeParse(v);

  it("accepts -1 for swap and pids, valid cpusets, and clears with null or an empty cpuset", () => {
    expect(ok({ memoryMb: 256, memorySwapMb: -1, pidsLimit: -1 }).success).toBe(true);
    expect(ok({ memoryMb: 256, memorySwapMb: 512, pidsLimit: 100, shmSizeMb: 64, cpuShares: 2, cpusetCpus: "0-3,5" }).success).toBe(true);
    expect(ok({ cpusetCpus: "2" }).success).toBe(true);
    expect(ok({ memorySwapMb: null, pidsLimit: null, shmSizeMb: null, cpuShares: null, cpusetCpus: null }).success).toBe(true);
    expect(ok({ cpusetCpus: "" }).success).toBe(true);
  });

  it("rejects out-of-range and malformed values", () => {
    expect(ok({ pidsLimit: 0 }).success).toBe(false);
    expect(ok({ pidsLimit: -2 }).success).toBe(false);
    expect(ok({ memorySwapMb: 8 }).success).toBe(false);
    expect(ok({ memorySwapMb: -2 }).success).toBe(false);
    expect(ok({ shmSizeMb: 0 }).success).toBe(false);
    expect(ok({ cpuShares: 1 }).success).toBe(false);
    expect(ok({ cpuShares: 262145 }).success).toBe(false);
    expect(ok({ cpusetCpus: "3-1" }).success).toBe(false); // reversed range
    expect(ok({ cpusetCpus: "a" }).success).toBe(false);
    expect(ok({ cpusetCpus: "0,1," }).success).toBe(false); // trailing comma
    expect(ok({ cpusetCpus: "0;rm" }).success).toBe(false);
    expect(ok({ cpusetCpus: Array.from({ length: 33 }, (_, i) => i).join(",") }).success).toBe(false); // > 64 chars
  });

  it("rejects a swap below the memory limit in the same payload (-1 is exempt)", () => {
    expect(ok({ memoryMb: 512, memorySwapMb: 256 }).success).toBe(false);
    expect(ok({ memoryMb: 512, memorySwapMb: 512 }).success).toBe(true);
    expect(ok({ memoryMb: 512, memorySwapMb: -1 }).success).toBe(true);
  });

  it("stays strict (unknown keys are rejected)", () => {
    expect(ok({ memoryMb: 256, memoryReservationMb: 128 }).success).toBe(false);
  });
});

describe("SetSourceSchema — edit source after create", () => {
  it("accepts a git URL / branch / image and rejects bad shapes", () => {
    expect(SetSourceSchema.safeParse({ gitUrl: "https://github.com/acme/app.git", gitBranch: "main" }).success).toBe(true);
    expect(SetSourceSchema.safeParse({ gitUrl: "git@github.com:acme/app.git" }).success).toBe(true);
    expect(SetSourceSchema.safeParse({ gitSourceId: null }).success).toBe(true); // unlink
    expect(SetSourceSchema.safeParse({ image: "nginx:1.27-alpine" }).success).toBe(true);
    expect(SetSourceSchema.safeParse({}).success).toBe(false); // at least one field
    expect(SetSourceSchema.safeParse({ gitUrl: "http://github.com/x/y" }).success).toBe(false); // http not allowed
    expect(SetSourceSchema.safeParse({ gitUrl: "file:///etc/passwd" }).success).toBe(false);
    expect(SetSourceSchema.safeParse({ gitBranch: "../../evil" }).success).toBe(false); // no ..
    expect(SetSourceSchema.safeParse({ gitBranch: "-x" }).success).toBe(false); // no leading -
    expect(SetSourceSchema.safeParse({ image: "-rm nginx" }).success).toBe(false); // option injection
    expect(SetSourceSchema.safeParse({ gitUrl: "https://github.com/x/y.git", foo: 1 }).success).toBe(false); // strict
  });
  it("accepts a hex commit SHA to pin (and null to unpin); rejects a non-hex / too-short ref", () => {
    expect(SetSourceSchema.safeParse({ gitCommit: "a1b2c3d" }).success).toBe(true); // 7 hex
    expect(SetSourceSchema.safeParse({ gitCommit: "9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c" }).success).toBe(true); // 40 hex
    expect(SetSourceSchema.safeParse({ gitCommit: null }).success).toBe(true); // unpin
    expect(SetSourceSchema.safeParse({ gitCommit: "abc123" }).success).toBe(false); // < 7
    expect(SetSourceSchema.safeParse({ gitCommit: "main" }).success).toBe(false); // not hex
    expect(SetSourceSchema.safeParse({ gitCommit: "abc1234; rm -rf /" }).success).toBe(false); // injection
  });
  it("accepts a YAML composePath and rejects a non-YAML / traversing one", () => {
    expect(SetSourceSchema.safeParse({ composePath: "deploy/docker-compose.yml" }).success).toBe(true);
    expect(SetSourceSchema.safeParse({ composePath: "stack.yaml" }).success).toBe(true);
    expect(SetSourceSchema.safeParse({ composePath: "Dockerfile" }).success).toBe(false); // not .yml/.yaml
    expect(SetSourceSchema.safeParse({ composePath: "../x.yml" }).success).toBe(false); // traversal
  });
});

describe("BASE_DIR / baseDirectory — monorepo build root", () => {
  it("accepts clean relative subdirectories", () => {
    for (const ok of ["apps/api", "packages/web-app", "a", "a.b/c-d"]) {
      expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", baseDirectory: ok }).success).toBe(true);
    }
  });
  it("rejects absolute, traversal and non-canonical forms", () => {
    for (const bad of ["/abs", "../x", "a/../b", ".", "./a", "a/", "a//b", "x/.git", "a b", "a;b", "$(x)", "a".repeat(513)]) {
      expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", baseDirectory: bad }).success).toBe(false);
    }
  });
  it("is valid for every build type and clearable with null", () => {
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", dockerfilePath: "Dockerfile", baseDirectory: "apps/api" }).success).toBe(true);
    expect(SetBuildSchema.safeParse({ buildType: "STATIC", buildCommand: "npm run build", outputDir: "dist", baseDirectory: "web" }).success).toBe(true);
    expect(SetBuildSchema.safeParse({ buildType: "HEROKU", baseDirectory: null }).success).toBe(true);
  });
});

describe("SetBuildSchema — edit build pack after create", () => {
  it("gates each build type's fields", () => {
    expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS" }).success).toBe(true);
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", dockerfilePath: "docker/Dockerfile" }).success).toBe(true);
    expect(SetBuildSchema.safeParse({ buildType: "STATIC", buildCommand: "npm run build", outputDir: "dist" }).success).toBe(true);
    // wrong-type fields are rejected
    expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", dockerfilePath: "Dockerfile" }).success).toBe(false);
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", buildCommand: "x" }).success).toBe(false);
    expect(SetBuildSchema.safeParse({ buildType: "STATIC", dockerfilePath: "Dockerfile" }).success).toBe(false);
    // path/command hardening
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", dockerfilePath: "/etc/passwd" }).success).toBe(false); // absolute
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", dockerfilePath: "../x/Dockerfile" }).success).toBe(false); // ..
    expect(SetBuildSchema.safeParse({ buildType: "STATIC", buildCommand: "a\nRUN evil", outputDir: "dist" }).success).toBe(false); // newline
    // dockerBuildTarget: DOCKERFILE-only, safe charset
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", dockerBuildTarget: "production" }).success).toBe(true);
    expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", dockerBuildTarget: "production" }).success).toBe(false); // wrong type
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", dockerBuildTarget: "prod stage; rm" }).success).toBe(false); // metachars
    expect(SetBuildSchema.safeParse({ buildType: "WAT" }).success).toBe(false);
    expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", foo: 1 }).success).toBe(false); // strict
  });
});

describe("SetConfigMountContentSchema — content-only mount edit", () => {
  it("accepts {target, content}, including empty content", () => {
    expect(SetConfigMountContentSchema.safeParse({ target: "/etc/redis.conf", content: "" }).success).toBe(true);
    expect(SetConfigMountContentSchema.safeParse({ target: "/etc/redis.conf", content: "appendonly yes\n" }).success).toBe(true);
  });

  it("rejects a NUL byte, oversize content, a missing target, and extra keys (selectors are immutable)", () => {
    expect(SetConfigMountContentSchema.safeParse({ target: "/x", content: "a\0b" }).success).toBe(false);
    expect(SetConfigMountContentSchema.safeParse({ target: "/x", content: "a".repeat(64 * 1024 + 1) }).success).toBe(false);
    expect(SetConfigMountContentSchema.safeParse({ content: "a" }).success).toBe(false);
    // .strict() blocks any attempt to change the server-controlled selectors through this endpoint
    expect(SetConfigMountContentSchema.safeParse({ target: "/x", content: "a", serviceName: "redis" }).success).toBe(false);
    expect(SetConfigMountContentSchema.safeParse({ target: "/x", content: "a", mode: "0600" }).success).toBe(false);
  });
});

describe("SetDeployHooksSchema — pre/post-deploy commands", () => {
  it("accepts commands, null (to clear), and multi-line shell", () => {
    expect(SetDeployHooksSchema.safeParse({ preDeployCommand: "npm run migrate", postDeployCommand: null }).success).toBe(true);
    expect(SetDeployHooksSchema.safeParse({ preDeployCommand: null, postDeployCommand: null }).success).toBe(true);
    expect(SetDeployHooksSchema.safeParse({ preDeployCommand: "set -e\n./migrate.sh", postDeployCommand: "curl x" }).success).toBe(true);
  });

  it("rejects a NUL byte, oversize commands, missing fields, and extra keys", () => {
    expect(SetDeployHooksSchema.safeParse({ preDeployCommand: "a\0b", postDeployCommand: null }).success).toBe(false);
    expect(SetDeployHooksSchema.safeParse({ preDeployCommand: "a".repeat(4001), postDeployCommand: null }).success).toBe(false);
    expect(SetDeployHooksSchema.safeParse({ preDeployCommand: "a" }).success).toBe(false); // postDeployCommand required (nullable)
    expect(SetDeployHooksSchema.safeParse({ preDeployCommand: null, postDeployCommand: null, foo: 1 }).success).toBe(false);
  });
});

describe("SetContainerCommandSchema — container ENTRYPOINT/CMD override", () => {
  it("accepts exec-form argv, [] (clear entrypoint) and null (image default)", () => {
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: ["sh", "-c"], containerCommand: ["node a.js"] }).success).toBe(true);
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: [], containerCommand: null }).success).toBe(true);
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: null, containerCommand: null }).success).toBe(true);
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: null, containerCommand: ["--port", "80"] }).success).toBe(true);
  });

  it("rejects a NUL/empty token, too many tokens, a non-array, missing fields and extra keys", () => {
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: null, containerCommand: ["a\0b"] }).success).toBe(false);
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: null, containerCommand: [""] }).success).toBe(false); // min(1) per token
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: null, containerCommand: Array.from({ length: 65 }, () => "x") }).success).toBe(false);
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: "sh", containerCommand: null }).success).toBe(false); // not an array
    expect(SetContainerCommandSchema.safeParse({ containerCommand: null }).success).toBe(false); // containerEntrypoint required (nullable)
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: null, containerCommand: null, foo: 1 }).success).toBe(false); // strict
  });

  it("rejects a command that is too long overall", () => {
    expect(SetContainerCommandSchema.safeParse({ containerEntrypoint: null, containerCommand: ["a".repeat(4096), "b".repeat(4096), "c".repeat(4096), "d".repeat(4096)] }).success).toBe(false);
  });
});

describe("SetBuildSecretsSchema", () => {
  const { SetBuildSecretsSchema } = jest.requireActual("./dto") as typeof import("./dto");
  it("accepts identifier ids, refuses shell-unsafe ids, caps the count", () => {
    expect(SetBuildSecretsSchema.safeParse({ buildSecrets: { NPM_TOKEN: "x", _k9: "" } }).success).toBe(true);
    for (const bad of ["bad-key", "9abc", "a b", "k;rm -rf /", "k,src=/etc/passwd", "a".repeat(129)]) {
      expect(SetBuildSecretsSchema.safeParse({ buildSecrets: { [bad]: "x" } }).success).toBe(false);
    }
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`K${i}`, "v"]));
    expect(SetBuildSecretsSchema.safeParse({ buildSecrets: many }).success).toBe(false);
    const p = (b: Record<string, unknown>) => SetBuildSecretsSchema.safeParse({ buildSecrets: b }).success;
    expect(p(Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`K${i}`, "v"])))).toBe(true);
    expect(p({ ["a".repeat(128)]: "x" })).toBe(true);
    expect(p({})).toBe(true);
    expect(p({ A: 1 })).toBe(false);
    // aggregate byte cap (the script is one bash -c argument): 48KiB in one value is fine, 48KiB+1 is not,
    // two 30KiB values are not, and multi-byte content is counted in BYTES
    expect(p({ A: "x".repeat(48 * 1024) })).toBe(true);
    expect(p({ A: "x".repeat(48 * 1024 + 1) })).toBe(false);
    expect(p({ A: "x".repeat(30 * 1024), B: "y".repeat(30 * 1024) })).toBe(false);
    expect(p({ A: "é".repeat(30 * 1024) })).toBe(false);
  });
});

describe("SetBuildSchema — git/build behaviour toggles", () => {
  const six = { gitSubmodules: true, gitLfs: true, gitShallowClone: false, disableBuildCache: true, injectEnvAsBuildArgs: true, sourceCommitMode: "BUILD" as const };
  it("accepts every toggle on a Dockerfile build, and none is required (omitted = keep)", () => {
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", ...six }).success).toBe(true);
    expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE" }).success).toBe(true);
  });
  it("accepts each toggle individually, including false", () => {
    for (const k of ["gitSubmodules", "gitLfs", "gitShallowClone", "disableBuildCache", "injectEnvAsBuildArgs"]) {
      expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", [k]: false }).success).toBe(true);
      expect(SetBuildSchema.safeParse({ buildType: "DOCKERFILE", [k]: "yes" }).success).toBe(false);
    }
  });
  it("sourceCommitMode is OFF | RUNTIME | BUILD", () => {
    for (const m of ["OFF", "RUNTIME", "BUILD"]) expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", sourceCommitMode: m }).success).toBe(true);
    expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", sourceCommitMode: "ALWAYS" }).success).toBe(false);
  });
  it("injectEnvAsBuildArgs=true is Dockerfile-only (false always round-trips)", () => {
    for (const t of ["NIXPACKS", "STATIC", "RAILPACK", "HEROKU"]) {
      expect(SetBuildSchema.safeParse({ buildType: t, injectEnvAsBuildArgs: true }).success).toBe(false);
      expect(SetBuildSchema.safeParse({ buildType: t, injectEnvAsBuildArgs: false }).success).toBe(true);
    }
  });
  it("disableBuildCache=true is refused for Railpack only", () => {
    expect(SetBuildSchema.safeParse({ buildType: "RAILPACK", disableBuildCache: true }).success).toBe(false);
    expect(SetBuildSchema.safeParse({ buildType: "RAILPACK", disableBuildCache: false }).success).toBe(true);
    for (const t of ["NIXPACKS", "DOCKERFILE", "STATIC", "HEROKU"]) expect(SetBuildSchema.safeParse({ buildType: t, disableBuildCache: true }).success).toBe(true);
  });
  it("stays strict about unknown keys", () => {
    expect(SetBuildSchema.safeParse({ buildType: "NIXPACKS", gitSubmodule: true }).success).toBe(false);
  });
});

describe("SetRestartPolicySchema — maxRetries", () => {
  it("accepts on-failure with a bounded count, and null/omitted", () => {
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "on-failure", maxRetries: 5 }).success).toBe(true);
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "on-failure", maxRetries: null }).success).toBe(true);
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "always", maxRetries: null }).success).toBe(true);
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: null }).success).toBe(true);
  });
  it("rejects a count with another policy, out of range, or non-integer", () => {
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "always", maxRetries: 5 }).success).toBe(false);
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: null, maxRetries: 5 }).success).toBe(false);
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "on-failure", maxRetries: 0 }).success).toBe(false);
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "on-failure", maxRetries: 1001 }).success).toBe(false);
    expect(SetRestartPolicySchema.safeParse({ restartPolicy: "on-failure", maxRetries: 1.5 }).success).toBe(false);
  });
});

describe("SetDeploySettingsSchema — stop grace + drain", () => {
  it("accepts in-range values, null (clear) and omitted", () => {
    expect(SetDeploySettingsSchema.safeParse({ stopGracePeriodSec: 1 }).success).toBe(true);
    expect(SetDeploySettingsSchema.safeParse({ stopGracePeriodSec: 3600 }).success).toBe(true);
    expect(SetDeploySettingsSchema.safeParse({ stopGracePeriodSec: null, drainSec: null }).success).toBe(true);
    expect(SetDeploySettingsSchema.safeParse({ drainSec: 0 }).success).toBe(true);
    expect(SetDeploySettingsSchema.safeParse({ drainSec: 300 }).success).toBe(true);
    expect(SetDeploySettingsSchema.safeParse({}).success).toBe(true);
  });
  it("rejects out-of-range and non-integer values", () => {
    expect(SetDeploySettingsSchema.safeParse({ stopGracePeriodSec: 0 }).success).toBe(false);
    expect(SetDeploySettingsSchema.safeParse({ stopGracePeriodSec: 3601 }).success).toBe(false);
    expect(SetDeploySettingsSchema.safeParse({ stopGracePeriodSec: 1.5 }).success).toBe(false);
    expect(SetDeploySettingsSchema.safeParse({ drainSec: 301 }).success).toBe(false);
    expect(SetDeploySettingsSchema.safeParse({ drainSec: -1 }).success).toBe(false);
  });
});

describe("SetNetworksSchema", () => {
  it("accepts tugra-apps, ordinary names, an alias, and alias null", () => {
    expect(SetNetworksSchema.safeParse({ networks: ["tugra-apps", "db-net"] }).success).toBe(true);
    expect(SetNetworksSchema.safeParse({ containerAlias: "api" }).success).toBe(true);
    expect(SetNetworksSchema.safeParse({ containerAlias: null }).success).toBe(true);
    expect(SetNetworksSchema.safeParse({ networks: [] }).success).toBe(true);
  });
  it("rejects reserved/invalid names, too many, duplicates, empty body, reserved alias", () => {
    for (const n of ["tugra-net", "tugra-proxy", "bridge", "host", "Foo", "a_b"]) {
      expect(SetNetworksSchema.safeParse({ networks: [n] }).success).toBe(false);
    }
    expect(SetNetworksSchema.safeParse({ networks: Array.from({ length: 11 }, (_, i) => `n${i}`) }).success).toBe(false);
    expect(SetNetworksSchema.safeParse({ networks: ["a", "a"] }).success).toBe(false);
    expect(SetNetworksSchema.safeParse({}).success).toBe(false);
    expect(SetNetworksSchema.safeParse({ containerAlias: "tugra-x" }).success).toBe(false);
    expect(SetNetworksSchema.safeParse({ networks: ["a"], foo: 1 }).success).toBe(false);
  });
});

describe("SetImageUpdateCheckSchema", () => {
  it("requires a strict boolean `enabled` and rejects extra keys", () => {
    expect(SetImageUpdateCheckSchema.safeParse({ enabled: true }).success).toBe(true);
    expect(SetImageUpdateCheckSchema.safeParse({ enabled: false }).success).toBe(true);
    expect(SetImageUpdateCheckSchema.safeParse({}).success).toBe(false);
    expect(SetImageUpdateCheckSchema.safeParse({ enabled: "yes" }).success).toBe(false);
    expect(SetImageUpdateCheckSchema.safeParse({ enabled: true, extra: 1 }).success).toBe(false);
  });
});

describe("SetEnvSchema — per-variable flags", () => {
  const ok = (b: unknown) => SetEnvSchema.safeParse(b);
  const msg = (b: unknown) => {
    const r = SetEnvSchema.safeParse(b);
    return r.success ? "" : r.error.issues.map((i) => i.message).join("|");
  };
  it("accepts the legacy { env } body and { env, flags }", () => {
    expect(ok({ env: { A: "1" } }).success).toBe(true);
    expect(ok({ env: { A: "1" }, flags: { A: { buildTime: true } } }).success).toBe(true);
    expect(ok({ env: { A: "1" }, flags: {} }).success).toBe(true);
  });
  it("rejects unknown flag fields (strict) and unknown body fields", () => {
    expect(ok({ env: { A: "1" }, flags: { A: { bogus: true } } }).success).toBe(false);
    expect(ok({ env: { A: "1" }, extra: 1 }).success).toBe(false);
  });
  it("rejects a flagged key that is not in env", () => {
    expect(ok({ env: { A: "1" }, flags: { B: { multiline: true } } }).success).toBe(false);
  });
  it("a newline without multiline is rejected with the exact legacy message; with multiline it is accepted", () => {
    expect(msg({ env: { A: "a\nb" }, flags: {} })).toBe("environment value must not contain a newline");
    // flags OMITTED: the DTO cannot see the stored flags, so the service decides (an old client re-sending a
    // stored multiline value must not be refused here); the service applies the same message when no flag exists.
    expect(ok({ env: { A: "a\nb" } }).success).toBe(true);
    expect(ok({ env: { A: "a\nb" }, flags: { A: { multiline: false } } }).success).toBe(false);
    expect(ok({ env: { A: "a\nb" }, flags: { A: { multiline: true } } }).success).toBe(true);
  });
  it("multiline on a reserved name is rejected; NUL is always rejected", () => {
    expect(ok({ env: { LD_PRELOAD: "a\nb" }, flags: { LD_PRELOAD: { multiline: true } } }).success).toBe(false);
    expect(ok({ env: { A: "a\u0000b" }, flags: { A: { multiline: true } } }).success).toBe(false);
  });
  it("still rejects bad key names", () => {
    expect(ok({ env: { "a=b": "1" } }).success).toBe(false);
  });
  it("template envOverride (EnvRecordSchema) still rejects any newline", () => {
    expect(EnvRecordSchema.safeParse({ A: "a\nb" }).success).toBe(false);
    expect(EnvRecordSchema.safeParse({ A: "ab" }).success).toBe(true);
  });
});

describe("CreateAppSchema — envFlags", () => {
  const base = { name: "x", serverId: "s1", image: "nginx" };
  it("accepts env + envFlags and a multiline value flagged multiline", () => {
    expect(CreateAppSchema.safeParse({ ...base, env: { PEM: "a\nb" }, envFlags: { PEM: { multiline: true } } }).success).toBe(true);
  });
  it("rejects a newline without the flag and a flag without its variable", () => {
    expect(CreateAppSchema.safeParse({ ...base, env: { PEM: "a\nb" } }).success).toBe(false);
    expect(CreateAppSchema.safeParse({ ...base, env: { A: "1" }, envFlags: { B: { literal: true } } }).success).toBe(false);
  });
});
