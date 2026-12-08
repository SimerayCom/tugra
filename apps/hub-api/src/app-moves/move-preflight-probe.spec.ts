import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildFitProbeScript, buildGitCheckScript, parseFitProbe, parseGitCheck, type FitProbeInput } from "./move-preflight-probe";

const ID = `sha256:${"a".repeat(64)}`;
const ID2 = `sha256:${"b".repeat(64)}`;

describe("buildFitProbeScript", () => {
  it("is read-only: no pull, no mkdir, no run, no rm; every marker has its builder", () => {
    const s = buildFitProbeScript({ tools: ["gunzip", "gpg"], runningContainer: "tugra_capp", imageRefs: ["minio/minio:RELEASE.1"], registryRefs: ["minio/minio:RELEASE.1"], hub: true, netHosts: ["registry-1.docker.io"] });
    expect(s).not.toMatch(/docker (pull|run|rm|rmi|stop|start|create)/);
    expect(s).not.toMatch(/\bmkdir\b|\brm \b/);
    for (const m of ["TUGRA_FIT_DOCKER", "TUGRA_FIT_ARCH", "TUGRA_FIT_TOOL gunzip", "TUGRA_FIT_TOOL gpg", "TUGRA_FIT_RUNNING", "TUGRA_FIT_IMG minio/minio:RELEASE.1", "TUGRA_FIT_REG minio/minio:RELEASE.1", "TUGRA_FIT_NET", "TUGRA_FIT_END"]) expect(s).toContain(m);
    expect(s).toContain("name=^/tugra_capp$");
    expect(s.trimEnd().endsWith("echo TUGRA_FIT_END")).toBe(true);
  });

  it("refuses names a shell must never see", () => {
    expect(() => buildFitProbeScript({ tools: ["curl; rm -rf /"] })).toThrow(/tool name/);
    expect(() => buildFitProbeScript({ tools: [], runningContainer: "x y" })).toThrow(/container/);
    expect(() => buildFitProbeScript({ tools: [], imageRefs: ["a`b`"] })).toThrow(/image ref/);
    expect(() => buildFitProbeScript({ tools: [], registryRefs: ["a b"] })).toThrow(/image ref/);
    expect(() => buildFitProbeScript({ tools: [], netHosts: ["a/b"] })).toThrow(/host/);
  });
});

describe("parseFitProbe", () => {
  const input: FitProbeInput = { tools: ["gunzip", "gpg"], runningContainer: "tugra_capp", imageRefs: ["app:1"], registryRefs: ["minio/minio:x"], hub: true, netHosts: ["registry-1.docker.io"] };
  const good = [
    "TUGRA_FIT_DOCKER 27.3.1",
    "TUGRA_FIT_ARCH arm64",
    "TUGRA_FIT_TOOL gunzip 1",
    "TUGRA_FIT_TOOL gpg 0",
    `TUGRA_FIT_RUNNING ${ID} 1048576 amd64`,
    `TUGRA_FIT_IMG app:1 ${ID2} - arm64`,
    "TUGRA_FIT_REG minio/minio:x GONE",
    "TUGRA_FIT_NET hub 200 0",
    "TUGRA_FIT_NET registry-1.docker.io 401 0",
    "TUGRA_FIT_END",
  ];

  it("reads every marker", () => {
    expect(parseFitProbe(good.join("\n"), input)).toEqual({
      docker: "27.3.1",
      arch: "arm64",
      tools: { gunzip: true, gpg: false },
      running: { state: "present", id: ID, sizeBytes: 1048576, arch: "amd64" },
      images: { "app:1": { id: ID2, sizeBytes: null, arch: "arm64" } },
      registry: { "minio/minio:x": "gone" },
      net: { hub: { http: 200, curlExit: 0 }, "registry-1.docker.io": { http: 401, curlExit: 0 } },
    });
  });

  it("NONE and unknown running states; ABSENT image; unreadable docker/arch are null", () => {
    const out = parseFitProbe(["TUGRA_FIT_DOCKER -", "TUGRA_FIT_ARCH -", "TUGRA_FIT_RUNNING NONE", "TUGRA_FIT_IMG app:1 ABSENT", "TUGRA_FIT_END"].join("\n"), { tools: [], runningContainer: "c", imageRefs: ["app:1"] })!;
    expect(out).toMatchObject({ docker: null, arch: null, running: { state: "none" }, images: { "app:1": null } });
    expect(parseFitProbe(["TUGRA_FIT_DOCKER 1.2.3", "TUGRA_FIT_ARCH amd64", "TUGRA_FIT_RUNNING -", "TUGRA_FIT_END"].join("\n"), { tools: [], runningContainer: "c" })!.running).toEqual({ state: "unknown" });
  });

  it("fails closed on a missing end marker, a missing or duplicated or unknown marker, and anything after the end", () => {
    expect(parseFitProbe(good.slice(0, -1).join("\n"), input)).toBeNull();
    expect(parseFitProbe(good.filter((l) => !l.startsWith("TUGRA_FIT_TOOL gpg")).join("\n"), input)).toBeNull();
    expect(parseFitProbe(good.filter((l) => !l.startsWith("TUGRA_FIT_NET hub")).join("\n"), input)).toBeNull();
    expect(parseFitProbe(good.filter((l) => !l.startsWith("TUGRA_FIT_RUNNING")).join("\n"), input)).toBeNull();
    expect(parseFitProbe([...good.slice(0, -1), "TUGRA_FIT_TOOL gunzip 1", "TUGRA_FIT_END"].join("\n"), input)).toBeNull();
    expect(parseFitProbe([...good, "TUGRA_FIT_TOOL gunzip 1"].join("\n"), input)).toBeNull();
    expect(parseFitProbe([...good.slice(0, -1), "TUGRA_FIT_WAT 1", "TUGRA_FIT_END"].join("\n"), input)).toBeNull();
    expect(parseFitProbe([...good.slice(0, -1), "TUGRA_FIT_TOOL other 1", "TUGRA_FIT_END"].join("\n"), input)).toBeNull();
    expect(parseFitProbe("", input)).toBeNull();
  });
});

describe("git check script", () => {
  it("goes through a temp dir: the token never reaches argv or the URL, the dir is removed on exit", () => {
    const s = buildGitCheckScript({ url: "https://git.example.com/o/r.git", branch: "main", sha: "abc1234", token: "ghs_SECRETVALUE", sshKey: null });
    expect(s).not.toContain("ghs_SECRETVALUE");
    expect(s).toContain("GIT_ASKPASS");
    expect(s).toContain("x-access-token@git.example.com");
    expect(s).toContain("trap 'rm -rf \"$D\"' EXIT");
    expect(s).toContain("--filter=blob:none");
    expect(s).toContain("abc1234^{commit}");
  });

  it("no pinned commit: only the branch is asked; a public repo has no askpass; an ssh repo without a key is AUTH without any network call", () => {
    const pub = buildGitCheckScript({ url: "https://git.example.com/o/r.git", branch: "main", sha: null, token: null, sshKey: null });
    expect(pub).not.toContain("GIT_ASKPASS");
    expect(pub).not.toContain("git clone");
    expect(pub).toContain("TUGRA_GIT_COMMIT NA");
    const nokey = buildGitCheckScript({ url: "git@git.example.com:o/r.git", branch: "main", sha: null, token: null, sshKey: null });
    expect(nokey).not.toContain("git ls-remote");
    expect(parseGitCheck(["echo", "TUGRA_GIT_BRANCH AUTH", "TUGRA_GIT_COMMIT NA", "TUGRA_GIT_END"].join("\n"))).toEqual({ branch: "auth", commit: "na" });
    const key = buildGitCheckScript({ url: "git@git.example.com:o/r.git", branch: "main", sha: null, token: null, sshKey: "KEYTEXT" });
    expect(key).not.toContain("KEYTEXT");
    expect(key).toContain("GIT_SSH_COMMAND");
  });

  it("refuses a hostile branch, commit or address", () => {
    const ok = { url: "https://g.example/o/r.git", branch: "main", sha: null, token: null, sshKey: null };
    expect(() => buildGitCheckScript({ ...ok, branch: "a;rm -rf /" })).toThrow(/branch/);
    expect(() => buildGitCheckScript({ ...ok, sha: "zz;" })).toThrow(/commit/);
    expect(() => buildGitCheckScript({ ...ok, url: "https://g.example/o r" })).toThrow(/address/);
  });

  it("parseGitCheck needs exactly one of each line and the end marker", () => {
    expect(parseGitCheck("TUGRA_GIT_BRANCH OK\nTUGRA_GIT_COMMIT GONE\nTUGRA_GIT_END")).toEqual({ branch: "ok", commit: "gone" });
    expect(parseGitCheck("TUGRA_GIT_BRANCH OK\nTUGRA_GIT_END")).toBeNull();
    expect(parseGitCheck("TUGRA_GIT_BRANCH OK\nTUGRA_GIT_BRANCH GONE\nTUGRA_GIT_COMMIT NA\nTUGRA_GIT_END")).toBeNull();
    expect(parseGitCheck("TUGRA_GIT_BRANCH OK\nTUGRA_GIT_COMMIT NA")).toBeNull();
    expect(parseGitCheck("TUGRA_GIT_BRANCH WAT\nTUGRA_GIT_COMMIT NA\nTUGRA_GIT_END")).toBeNull();
  });
});

// ───────────── shell lab: the real scripts under bash with stubbed docker / curl / git ─────────────

function lab(stubs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "fitlab-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const run = (script: string, env: Record<string, string> = {}) =>
    spawnSync("bash", ["-c", script], { env: { PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: "utf8" });
  return { dir, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const DOCKER_STUB = `
case "$1" in
  version) echo 27.3.1 ;;
  info) case "$*" in *Architecture*) echo x86_64 ;; *) echo ok ;; esac ;;
  ps) echo c1 ;;
  inspect) echo "${ID}" ;;
  image)
    shift; [ "$1" = inspect ] || exit 1; shift
    if [ "$1" = -f ]; then
      case "$3" in "${ID}") echo "${ID} 5000 amd64" ;; local:1) echo "${ID2} 2048 arm64" ;; *) exit 1 ;; esac
    else
      [ "$1" = local:1 ] || exit 1
    fi ;;
  manifest)
    shift; shift
    case "$1" in
      minio/minio:gone) echo "unauthorized: authentication required" >&2; exit 1 ;;
      ok/img:1) echo '{"manifests":[{"platform":{"architecture":"amd64","os":"linux"}}]}' ;;
      arm/only:1) echo '{"manifests":[{"platform":{"architecture":"arm64","os":"linux"}}]}' ;;
      *) echo "weird" >&2; exit 1 ;;
    esac ;;
esac`;

describe("fit probe under bash", () => {
  const l = lab({ docker: DOCKER_STUB, curl: `case "$*" in *"/health"*) printf 200; exit 0 ;; *registry-1*) printf 401; exit 0 ;; *) exit 28 ;; esac`, gpg: "exit 0" });
  afterAll(() => l.done());

  it("a healthy host: docker version and arch (x86_64 normalised), tools, the running image, registry verdicts and reachability", () => {
    const input: FitProbeInput = {
      tools: ["gpg", "no-such-tool"],
      runningContainer: "tugra_capp",
      imageRefs: ["local:1", "missing:1"],
      registryRefs: ["minio/minio:gone", "ok/img:1", "arm/only:1", "weird:1"],
      hub: true,
      netHosts: ["registry-1.docker.io", "blocked.example.com"],
    };
    const r = l.run(buildFitProbeScript(input), { TUGRA_HUB_ORIGIN: "https://hub.example.com" });
    const p = parseFitProbe(r.stdout, input)!;
    expect(p).not.toBeNull();
    expect(p).toMatchObject({
      docker: "27.3.1",
      arch: "amd64",
      tools: { gpg: true, "no-such-tool": false },
      running: { state: "present", id: ID, sizeBytes: 5000, arch: "amd64" },
      registry: { "minio/minio:gone": "auth", "ok/img:1": "ok", "arm/only:1": "noarch", "weird:1": "unknown" },
      net: { hub: { http: 200, curlExit: 0 }, "registry-1.docker.io": { http: 401, curlExit: 0 }, "blocked.example.com": { http: 0, curlExit: 28 } },
    });
    expect(p.images["local:1"]).toEqual({ id: ID2, sizeBytes: 2048, arch: "arm64" });
    expect(p.images["missing:1"]).toBeNull();
  });

  it("an image the host already holds is LOCAL (it is never pulled); no hub origin is reported as curl exit 64", () => {
    const input: FitProbeInput = { tools: [], registryRefs: ["local:1"], hub: true };
    const p = parseFitProbe(l.run(buildFitProbeScript(input)).stdout, input)!;
    expect(p.registry["local:1"]).toBe("local");
    expect(p.net.hub).toEqual({ http: 0, curlExit: 64 });
  });
});

describe("fit probe: no docker answer", () => {
  const l = lab({ docker: "exit 1" });
  afterAll(() => l.done());
  it("unreadable engine and no container info are reported as unknown, never as a clean host", () => {
    const input: FitProbeInput = { tools: [], runningContainer: "tugra_capp" };
    const p = parseFitProbe(l.run(buildFitProbeScript(input)).stdout, input)!;
    expect(p.docker).toBeNull();
    expect(p.running).toEqual({ state: "unknown" });
  });
});

describe("git check under bash", () => {
  const gitStub = (opts: { lsRc: number; err?: string; cloneRc?: number; hasCommit?: boolean }) =>
    `case "$1" in
  ls-remote) [ -n "${opts.err ?? ""}" ] && echo "${opts.err ?? ""}" >&2; exit ${opts.lsRc} ;;
  clone) exit ${opts.cloneRc ?? 0} ;;
  -C) exit ${opts.hasCommit === false ? 1 : 0} ;;
esac`;
  const check = (opts: Parameters<typeof gitStub>[0], sha: string | null = "abc1234", token: string | null = null) => {
    const l = lab({ git: gitStub(opts) });
    try {
      const builds = join(l.dir, "builds");
      mkdirSync(builds);
      const r = l.run(buildGitCheckScript({ url: "https://git.example.com/o/r.git", branch: "main", sha, token, sshKey: null }).split("/etc/tugra/builds").join(builds));
      return parseGitCheck(r.stdout);
    } finally {
      l.done();
    }
  };

  it("branch and commit present", () => expect(check({ lsRc: 0 })).toEqual({ branch: "ok", commit: "ok" }));
  it("the branch was deleted on the remote (ls-remote --exit-code answers 2)", () => expect(check({ lsRc: 2 })).toEqual({ branch: "gone", commit: "na" }));
  it("the stored access was rejected", () => expect(check({ lsRc: 128, err: "fatal: Authentication failed for https://x" }, null, "tok")).toEqual({ branch: "auth", commit: "na" }));
  it("a repository the remote does not know (or hides from this token)", () => expect(check({ lsRc: 128, err: "remote: Repository not found." }, null)).toEqual({ branch: "norepo", commit: "na" }));
  it("a network failure is UNKNOWN, never a verdict", () => expect(check({ lsRc: 128, err: "fatal: unable to access: Could not resolve host" }, null)).toEqual({ branch: "unknown", commit: "na" }));
  it("the pinned commit is gone from the history", () => expect(check({ lsRc: 0, hasCommit: false })).toEqual({ branch: "ok", commit: "gone" }));
  it("a history clone that fails leaves the commit UNKNOWN", () => expect(check({ lsRc: 0, cloneRc: 128 })).toEqual({ branch: "ok", commit: "unknown" }));

  it("leaves nothing behind: the temp dir (with the token in it) is removed", () => {
    const l = lab({ git: gitStub({ lsRc: 0 }) });
    const builds = join(l.dir, "builds");
    mkdirSync(builds);
    const script = buildGitCheckScript({ url: "https://git.example.com/o/r.git", branch: "main", sha: null, token: "tok", sshKey: null }).split("/etc/tugra/builds").join(builds);
    const r = l.run(script);
    expect(parseGitCheck(r.stdout)).toEqual({ branch: "ok", commit: "na" });
    expect(readFileSync(join(l.dir, "bin", "git"), "utf8")).toContain("ls-remote");
    expect(spawnSync("ls", ["-A", builds], { encoding: "utf8" }).stdout.trim()).toBe("");
    l.done();
  });
});
