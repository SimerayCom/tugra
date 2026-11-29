import { buildRunScript, LOG_ROTATION_ARGS, type AppSpec } from "./deploy-script";
import { runCarryArgs, validRunCarry, type AppRunCarry, type CarryTarget } from "./run-carry";

const target = (o: Partial<CarryTarget> = {}): CarryTarget => ({ optionTokens: [], volumePaths: [], hostMountPaths: [], sourceCommitSet: false, ...o });
const carry: AppRunCarry = {
  v: 1,
  host: { ulimits: [{ name: "nofile", soft: 262144, hard: 262144 }], tmpfs: { "/run/cache": "size=64m" }, memorySwappiness: 60, cpuShares: 1024, capAdd: ["NET_ADMIN"], init: true, extraHosts: ["db.internal:10.0.0.5"] },
  mounts: [{ type: "bind", source: "/srv/ca.pem", destination: "/etc/ssl/ca.pem" }],
  env: ["COOLIFY_CONTAINER_NAME=webuuid-101010", "SOURCE_COMMIT=abc1234"],
};

describe("run carry (what Coolify's container ran with beyond the record)", () => {
  it("adds every recorded setting the record does not say itself, each value quoted", () => {
    const { flags, ownLog } = runCarryArgs(carry, target());
    expect(flags).toContain("--ulimit 'nofile=262144:262144'");
    expect(flags).toContain("--tmpfs '/run/cache:size=64m'");
    expect(flags).toContain("--memory-swappiness 60");
    expect(flags).toContain("--cpu-shares 1024");
    expect(flags).toContain("--init");
    expect(flags).toContain("--add-host 'db.internal:10.0.0.5'");
    expect(flags).toContain("-v '/srv/ca.pem:/etc/ssl/ca.pem:ro'");
    expect(flags).toContain("-e 'COOLIFY_CONTAINER_NAME=webuuid-101010'");
    expect(flags).toContain("-e 'SOURCE_COMMIT=abc1234'");
    expect(ownLog).toBe(false);
  });

  it("never overrides what the record sets: its limits, its raw options, its variables, its mounts", () => {
    const { flags } = runCarryArgs(carry, target({ cpuShares: 512, optionTokens: ["--ulimit", "nofile=1024:2048", "--init"], env: { SOURCE_COMMIT: "mine" }, hostMountPaths: ["/etc/ssl/ca.pem"], sourceCommitSet: false }));
    expect(flags).not.toContain("--cpu-shares");
    expect(flags).not.toContain("--ulimit");
    expect(flags).not.toContain("--init");
    expect(flags).not.toContain("SOURCE_COMMIT");
    expect(flags).not.toContain("/etc/ssl/ca.pem");
    expect(flags).toContain("--memory-swappiness 60");
  });

  it("adds Coolify's runtime variables it left empty (no domain, no branch) as empty, and never over the app's own", () => {
    const c = { v: 1, env: ["COOLIFY_FQDN=", "COOLIFY_URL=", "COOLIFY_BRANCH=", "SOURCE_COMMIT=3f9c2b1e8d7a"] };
    expect(runCarryArgs(c, target({ env: { COOLIFY_BRANCH: "main" } })).flags).toBe("-e 'COOLIFY_FQDN=' -e 'COOLIFY_URL=' -e 'SOURCE_COMMIT=3f9c2b1e8d7a'");
  });

  it("carries what widens the container's reach into the host only where the owner allows privileged options", () => {
    const h: AppRunCarry = { v: 1, host: { capAdd: ["SYS_ADMIN"], privileged: true, devices: ["/dev/fuse:/dev/fuse:rwm"], securityOpt: ["apparmor=unconfined"] } };
    expect(runCarryArgs(h, target()).flags).toBe("");
    const allowed = runCarryArgs(h, target({ allowPrivilegedDockerOptions: true })).flags;
    expect(allowed).toContain("--cap-add 'SYS_ADMIN'");
    expect(allowed).toContain("--privileged");
    expect(allowed).toContain("--device '/dev/fuse:/dev/fuse:rwm'");
  });

  it("a carried log driver replaces Tugra's json-file rotation on the run line (its options would be refused by another driver)", () => {
    const app: AppSpec = { id: "abc", image: "nginx:1.27", env: {}, hostPort: null, containerPort: 80, runCarry: { v: 1, host: { log: { type: "fluentd", opts: { "fluentd-address": "127.0.0.1:24224", tag: "app" } } } } };
    const s = buildRunScript(app, "v1", false);
    expect(s).toContain("--log-driver 'fluentd' --log-opt 'fluentd-address=127.0.0.1:24224' --log-opt 'tag=app'");
    expect(s).not.toContain(LOG_ROTATION_ARGS);
    // without a carry the run line is what it always was
    expect(buildRunScript({ ...app, runCarry: undefined }, "v1", false)).toContain(LOG_ROTATION_ARGS);
  });

  it("the run line of an app with a carry runs Coolify's ulimits and tmpfs", () => {
    const app: AppSpec = { id: "abc", image: "nginx:1.27", env: {}, hostPort: null, containerPort: 80, runCarry: carry };
    const s = buildRunScript(app, "v1", false);
    expect(s).toContain("--ulimit 'nofile=262144:262144'");
    expect(s).toContain("--tmpfs '/run/cache:size=64m'");
  });

  it("a stored value that is not a carry is ignored (never half-applied): an unknown field, a secret-looking variable, a writable mount, an unsupported setting", () => {
    expect(validRunCarry(carry)).toBe(true);
    expect(validRunCarry({ v: 1, host: { bogus: 1 } })).toBe(false);
    expect(validRunCarry({ v: 1, env: ["API_KEY=secret"] })).toBe(false);
    expect(validRunCarry({ v: 1, mounts: [{ type: "bind", source: "/a", destination: "/b", rw: true }] })).toBe(false);
    expect(validRunCarry({ v: 1, host: { unsupported: ["ip"] } })).toBe(false);
    expect(validRunCarry({ v: 1, host: { capAdd: ["NET_ADMIN; rm -rf /"] } })).toBe(false);
    expect(runCarryArgs({ v: 1, env: ["API_KEY=secret"] }, target()).flags).toBe("");
  });
});
