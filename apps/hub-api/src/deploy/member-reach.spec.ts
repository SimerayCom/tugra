import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafeCompose, exceptionGivesHost } from "./compose-safety";
import { classifyViolation } from "./compose-policy-rules";
import { buildBuildOnlyScript, builderSymlinkSteps, dockerfileInCloneSteps } from "./deploy-script";
import { assertSafeDockerOptions } from "./docker-options-safety";
import { logDriverProblem, logOptionProblem } from "./log-driver-safety";

const APP = "cmabcdefghijklmnopqrstuv1";
const OTHER = "cmabcdefghijklmnopqrstuv2";

describe("the Dockerfile of a repository is a file of the repository", () => {
  let d: string;
  beforeEach(() => {
    d = mkdtempSync(join(tmpdir(), "dfclone-"));
    mkdirSync(join(d, "host"));
    writeFileSync(join(d, "host/dns.env"), "SECRET=1\n");
    mkdirSync(join(d, "clone/docker"), { recursive: true });
    writeFileSync(join(d, "clone/docker/Dockerfile"), "FROM x\n");
    symlinkSync(join(d, "host"), join(d, "clone/l"));
    symlinkSync(join(d, "host/dns.env"), join(d, "clone/direct"));
    symlinkSync("docker", join(d, "clone/inside"));
    mkdirSync(join(d, "clone-2"));
    writeFileSync(join(d, "clone-2/Dockerfile"), "FROM y\n");
  });
  afterEach(() => rmSync(d, { recursive: true, force: true }));
  const check = (path: string) => {
    try {
      return execFileSync("bash", ["-c", ["set -e", ...dockerfileInCloneSteps(join(d, "clone", path), join(d, "clone")), "echo ok"].join("\n")], { encoding: "utf8" }).trim();
    } catch (e) {
      return String((e as { stdout: string }).stdout).trim();
    }
  };

  it("a link that leaves the clone is refused wherever it is on the path; one that stays inside is not", () => {
    expect(check("docker/Dockerfile")).toBe("ok");
    expect(check("inside/Dockerfile")).toBe("ok");
    for (const out of ["l/dns.env", "direct", "../clone-2/Dockerfile"]) expect(check(out)).toMatch(/resolves outside the repository/);
    for (const none of ["nope", "docker"]) expect(check(none)).toMatch(/Dockerfile not found/);
  });

  it("every Dockerfile build of a repository checks it before anything reads it, with build arguments and without", () => {
    const app = { id: "app1", name: "a", source: "GIT", buildType: "DOCKERFILE", gitUrl: "https://github.com/o/r.git", gitBranch: "main", dockerfilePath: "l/dns.env" };
    for (const more of [{}, { buildArgs: { A: "1" } }, { buildArgs: { API_SECRET: "x" } }, { baseDirectory: "apps/api" }]) {
      const s = buildBuildOnlyScript({ ...app, ...more } as never, "v1", false);
      const at = s.indexOf("resolves outside the repository - refusing to read it");
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(s.indexOf("docker build "));
      if (s.includes("awk ")) expect(at).toBeLessThan(s.indexOf("awk "));
    }
  });
});

describe("a builder that reads the repository on the server", () => {
  it("stops at a symlink that reaches a file outside it, and only at such a one", () => {
    const d = mkdtempSync(join(tmpdir(), "bsym-"));
    try {
      const clone = join(d, "clone");
      mkdirSync(join(clone, "a b"), { recursive: true });
      writeFileSync(join(d, "host.env"), "SECRET=1\n");
      writeFileSync(join(clone, "real"), "x");
      symlinkSync("real", join(clone, "in"));
      symlinkSync(join(d, "missing"), join(clone, "dangling"));
      symlinkSync("/dev/null", join(clone, "off"));
      const run = () => execFileSync("bash", ["-c", ["set -e", ...builderSymlinkSteps(clone), "echo ok"].join("\n")], { encoding: "utf8" }).trim();
      expect(run()).toBe("ok");
      symlinkSync(join(d, "host.env"), join(clone, "a b/nixpacks.toml"));
      let out = "";
      try {
        run();
      } catch (e) {
        out = String((e as { stdout: string }).stdout);
      }
      expect(out).toMatch(/the symlink a b\/nixpacks\.toml points outside the repository/);
      expect(out).not.toContain("ok");
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  it("runs before each of them, and not for a Dockerfile or a static site", () => {
    const s = (buildType: string) => buildBuildOnlyScript({ id: "app1", name: "a", source: "GIT", buildType, gitUrl: "https://github.com/o/r.git", gitBranch: "main" } as never, "v1", false);
    for (const [type, cmd] of [["NIXPACKS", "nixpacks plan"], ["RAILPACK", "railpack build"], ["HEROKU", "pack build"]]) {
      const at = s(type).indexOf("refusing to build");
      expect(at).toBeGreaterThan(0);
      expect(at).toBeLessThan(s(type).indexOf(cmd));
    }
    for (const type of ["DOCKERFILE", "STATIC"]) expect(s(type)).not.toContain("refusing to build");
  });
});

describe("where a member may send a container's logs", () => {
  const compose = (logging: string) => `services:\n  web:\n    image: nginx\n    logging: ${logging}\n`;
  it("only the drivers that keep them on the server, unless the instance owner allows more for the app", () => {
    for (const ok of ['{ driver: json-file, options: { max-size: "10m", max-file: "3" } }', "{ driver: local }", "{ driver: none }", '{ options: { max-size: "1m" } }']) expect(() => assertSafeCompose(compose(ok))).not.toThrow();
    for (const bad of ['{ driver: syslog, options: { syslog-address: "tcp://10.0.0.1:514" } }', "{ driver: awslogs }", '{ driver: "${D}" }', '{ options: { splunk-url: "http://10.0.0.1" } }', "syslog"]) {
      expect(() => assertSafeCompose(compose(bad))).toThrow(/log/);
      expect(() => assertSafeCompose(compose(bad), { allowHostBinds: true })).not.toThrow();
    }
    for (const ok of ["--log-driver json-file --log-opt max-size=5m", "--log-driver=local"]) expect(() => assertSafeDockerOptions(ok)).not.toThrow();
    for (const bad of ["--log-driver syslog", "--log-driver=splunk", "--log-opt syslog-address=udp://10.0.0.1:514", "--log-opt=awslogs-group=x"]) {
      expect(() => assertSafeDockerOptions(bad)).toThrow(/log/);
      expect(() => assertSafeDockerOptions(bad, { allowPrivileged: true })).not.toThrow();
    }
  });

  it("the refusal has a rule and a fix of its own", () => {
    for (const m of [logDriverProblem("syslog"), logOptionProblem("splunk-url")]) expect(classifyViolation(String(m))).toMatchObject({ rule: "log-driver", field: "logging" });
  });
});

describe("a volume made of an image", () => {
  const compose = (source: string) => `services:\n  web:\n    image: nginx\n    volumes:\n      - type: image\n        source: ${source}\n        target: /x\n`;
  it("cannot be another app's own image", () => {
    expect(() => assertSafeCompose(compose(`tugra_${OTHER}:v1`), { project: `tugra_${APP}` })).toThrow(/Tugra-owned image/);
    expect(() => assertSafeCompose(compose("alpine:3"), { project: `tugra_${APP}` })).not.toThrow();
  });
});

describe("exceptionGivesHost", () => {
  it("tells what hands over the server from a plain file of it", () => {
    for (const e of ["p|bind:/var/run/docker.sock", "g|privileged", "g|pid:host", "b|network_mode:host", "w|cap_add:SYS_MODULE", "s|security_opt:seccomp=unconfined", "g|bind:/run/user/1000/podman/podman.sock"]) expect(exceptionGivesHost(e)).toBe(true);
    for (const e of ["i|bind:/etc/localtime", "m|bind:/dev/urandom", "p|cap_add:NET_ADMIN"]) expect(exceptionGivesHost(e)).toBe(false);
  });
});
