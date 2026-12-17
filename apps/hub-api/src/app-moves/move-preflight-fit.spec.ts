import { MOVE_EXTRA_TOOLS, MOVE_MIN_AGENT_VERSION, carryBlock, curlReason, decideImageStrategy, evaluateFit, parseEngineVersion, pickGitToken, registryHostOf, tolerantDecrypt, type FitApp, type FitFacts, type FitServer, type ImageStrategyInput } from "./move-preflight-fit";
import type { FitProbe } from "./move-preflight-probe";

const GiB = 1024 ** 3;
const ID = `sha256:${"a".repeat(64)}`;

const server = (id: string, over: Partial<FitServer> = {}): FitServer => ({ id, name: id, online: true, agentVersion: "0.1.0-beta.89", arch: "amd64", dns01: false, ...over });
const probe = (over: Partial<FitProbe> = {}): FitProbe => ({
  docker: "27.3.1",
  arch: "amd64",
  tools: { gunzip: true, awk: true, base64: true, mktemp: true, git: true, gpg: true },
  running: null,
  images: {},
  registry: {},
  net: {},
  ...over,
});
const app = (over: Partial<FitApp> = {}): FitApp => ({ name: "blog", source: "IMAGE", prebuildEligible: false, pinSha: null, gitBranch: "main", hasGitCredentials: false, registryRefs: [], localRefs: [], needsDns01: false, ...over });
const gitApp = (over: Partial<FitApp> = {}): FitApp => app({ source: "GIT", prebuildEligible: true, pinSha: "abcdef0123456789", ...over });
const facts = (over: Partial<FitFacts> = {}): FitFacts => ({
  server: { source: server("s1"), target: server("s2") },
  probe: { source: probe(), target: probe() },
  failed: { source: false, target: false },
  git: { state: "skipped" },
  needTools: { source: MOVE_EXTRA_TOOLS, target: MOVE_EXTRA_TOOLS },
  maxImageBytes: 40 * GiB,
  carryRegistryImages: false,
  live: false,
  ...over,
});
const blockers = (r: ReturnType<typeof evaluateFit>) => r.findings.filter((x) => x.kind === "blocker").map((x) => x.code);
const warns = (r: ReturnType<typeof evaluateFit>) => r.findings.filter((x) => x.kind === "warning").map((x) => x.code);
const running = (over: Record<string, unknown> = {}): FitProbe["running"] => ({ state: "present", id: ID, sizeBytes: 1 * GiB, arch: "amd64", ...over }) as FitProbe["running"];

describe("a healthy pair of hosts", () => {
  it("has no finding at all", () => expect(evaluateFit(app(), facts()).findings).toEqual([]));
});

describe("row 80: agent version", () => {
  it("blocks an agent older than the minimum, on either side, with both versions", () => {
    const r = evaluateFit(app(), facts({ server: { source: server("s1", { agentVersion: "0.1.0-beta.77" }), target: server("s2") } }));
    expect(r.findings).toEqual([expect.objectContaining({ kind: "blocker", code: "agent_version_too_old", details: { side: "source", server: "s1", serverId: "s1", version: "0.1.0-beta.77", minVersion: MOVE_MIN_AGENT_VERSION } })]);
    expect(blockers(evaluateFit(app(), facts({ server: { source: server("s1"), target: server("s2", { agentVersion: "0.0.9" }) } })))).toEqual(["agent_version_too_old"]);
  });
  it("the minimum itself and newer pass; a server that never reported a version, or a garbled one, is a blocker (fail closed)", () => {
    expect(blockers(evaluateFit(app(), facts({ server: { source: server("s1", { agentVersion: MOVE_MIN_AGENT_VERSION }), target: server("s2", { agentVersion: "0.2.0" }) } })))).toEqual([]);
    expect(blockers(evaluateFit(app(), facts({ server: { source: server("s1", { agentVersion: null }), target: server("s2", { agentVersion: "weird" }) } })))).toEqual(["agent_version_too_old", "agent_version_too_old"]);
  });
  it("an offline agent is reported by its own blocker, not here; a caller that does not supply versions skips the check", () => {
    expect(blockers(evaluateFit(app(), facts({ server: { source: server("s1", { online: false, agentVersion: null }), target: server("s2") } })))).toEqual([]);
    expect(blockers(evaluateFit(app(), facts({ server: { source: server("s1", { agentVersion: undefined }), target: server("s2") } })))).toEqual([]);
  });
});

describe("row 85: Docker engine", () => {
  it("blocks an engine below 20.10 or one whose version could not be read, naming the version", () => {
    const old = evaluateFit(app(), facts({ probe: { source: probe(), target: probe({ docker: "19.03.15" }) } }));
    expect(old.findings[0]).toMatchObject({ code: "docker_too_old", details: { side: "target", version: "19.03.15", minVersion: "20.10.0" } });
    expect(blockers(evaluateFit(app(), facts({ probe: { source: probe({ docker: null }), target: probe() } })))).toEqual(["docker_too_old"]);
  });
  it("20.10 (two parts), 20.10.24 and 29.0.0-rc.1 pass", () => {
    for (const v of ["20.10", "20.10.24", "29.0.0-rc.1", "27.3.1"]) expect(blockers(evaluateFit(app(), facts({ probe: { source: probe(), target: probe({ docker: v }) } })))).toEqual([]);
    expect(parseEngineVersion("20.10")?.core).toEqual([20, 10, 0]);
    expect(parseEngineVersion("nonsense")).toBeNull();
  });
});

describe("row 86: tools", () => {
  it("names the tools missing on each side", () => {
    const r = evaluateFit(app(), facts({ probe: { source: probe({ tools: { gunzip: true, awk: false, base64: true, mktemp: true } }), target: probe({ tools: { gunzip: false, awk: true, base64: false, mktemp: true } }) } }));
    expect(r.missingTools).toEqual({ source: ["awk"], target: ["gunzip", "base64"] });
  });
  it("only the tools this move needs count (git for a Git app, gpg for a project's databases)", () => {
    const f = facts({ needTools: { source: MOVE_EXTRA_TOOLS, target: [...MOVE_EXTRA_TOOLS, "git", "gpg"] }, probe: { source: probe(), target: probe({ tools: { gunzip: true, awk: true, base64: true, mktemp: true, git: false, gpg: false } }) } });
    expect(evaluateFit(app(), f).missingTools.target).toEqual(["git", "gpg"]);
    expect(evaluateFit(app(), facts({ probe: { source: probe(), target: probe({ tools: { ...probe().tools, git: false } }) } })).missingTools.target).toEqual([]);
  });
});

describe("row 32: the target reaches the hub and the registries (stateless firewall)", () => {
  it("a timeout towards the hub is a blocker with the curl exit and the reason; a registry curl cannot reach is only a warning", () => {
    const r = evaluateFit(app(), facts({ probe: { source: probe(), target: probe({ net: { hub: { http: 0, curlExit: 28 }, "registry-1.docker.io": { http: 0, curlExit: 6 } } }) } }));
    expect(r.findings.map((x) => x.details)).toEqual([
      expect.objectContaining({ target: "hub", curlExit: 28, reason: "timeout", server: "s2" }),
      expect.objectContaining({ target: "registry-1.docker.io", curlExit: 6, reason: "dns" }),
    ]);
    expect(blockers(r)).toEqual(["target_unreachable"]);
    expect(warns(r)).toEqual(["registry_unreachable"]);
  });
  it("any HTTP answer (even 401 from a registry) means reachable; a missing hub origin is its own reason", () => {
    expect(evaluateFit(app(), facts({ probe: { source: probe(), target: probe({ net: { hub: { http: 200, curlExit: 0 }, "registry-1.docker.io": { http: 401, curlExit: 0 } } }) } })).findings).toEqual([]);
    expect(evaluateFit(app(), facts({ probe: { source: probe(), target: probe({ net: { hub: { http: 0, curlExit: 64 } } }) } })).findings[0].details).toMatchObject({ reason: "no_origin" });
    expect([28, 6, 7, 35, 60, 99].map(curlReason)).toEqual(["timeout", "dns", "refused", "tls", "tls", "other"]);
  });
});

describe("a probe that failed is a blocker, never a clean host", () => {
  it("fit_probe_failed names the side; an offline side is left to its own blocker", () => {
    const r = evaluateFit(app(), facts({ probe: { source: probe(), target: null }, failed: { source: false, target: true } }));
    expect(r.findings).toEqual([expect.objectContaining({ code: "fit_probe_failed", details: expect.objectContaining({ side: "target" }) })]);
    expect(evaluateFit(app(), facts({ server: { source: server("s1"), target: server("s2", { online: false }) }, probe: { source: probe(), target: null }, failed: { source: false, target: false } })).findings).toEqual([]);
  });
});

describe("MinIO: a registry image that cannot be pulled any more", () => {
  const minio = "minio/minio:RELEASE.2025-04-22T22-12-26Z";
  const f = (state: "auth" | "gone" | "ok" | "local" | "unknown" | "noarch", srcHas: boolean, carry = false) =>
    facts({ carryRegistryImages: carry, probe: { source: probe({ images: { [minio]: srcHas ? { id: ID, sizeBytes: 1, arch: "amd64" } : null } }), target: probe({ registry: { [minio]: state } }) } });

  it("blocks with the image, the registry's answer and whether the old server still holds a copy", () => {
    expect(evaluateFit(app({ registryRefs: [minio] }), f("auth", true)).findings).toEqual([expect.objectContaining({ kind: "blocker", code: "image_not_pullable", details: { image: minio, reason: "auth", sourceHasCopy: true } })]);
    expect(evaluateFit(app({ source: "COMPOSE", registryRefs: [minio] }), f("gone", false)).findings[0].details).toEqual({ image: minio, reason: "gone", sourceHasCopy: false });
  });
  it("when the runner carries registry images, a copy on the old server turns it into a warning; without a copy it still blocks", () => {
    expect(evaluateFit(app({ registryRefs: [minio] }), f("auth", true, true)).findings).toEqual([expect.objectContaining({ kind: "warning", code: "image_carried" })]);
    expect(blockers(evaluateFit(app({ registryRefs: [minio] }), f("auth", false, true)))).toEqual(["image_not_pullable"]);
  });
  it("a served, local or unverifiable image: no blocker (unknown is a warning)", () => {
    for (const s of ["ok", "local"] as const) expect(evaluateFit(app({ registryRefs: [minio] }), f(s, false)).findings).toEqual([]);
    expect(evaluateFit(app({ registryRefs: [minio] }), f("unknown", false)).findings).toEqual([expect.objectContaining({ kind: "warning", code: "registry_unverified" })]);
  });
});

describe("row 44: architecture", () => {
  it("a manifest list without the target's architecture blocks", () => {
    const r = evaluateFit(app({ registryRefs: ["x/y:1"] }), facts({ probe: { source: probe(), target: probe({ arch: "arm64", registry: { "x/y:1": "noarch" } }) } }));
    expect(r.findings).toEqual([expect.objectContaining({ code: "arch_mismatch", details: { image: "x/y:1", targetArch: "arm64", reason: "registry" } })]);
  });
  it("a Tugra-owned local image built for the other architecture blocks; same or unknown architecture passes", () => {
    const ref = "localhost/tugra-exact/app-c1:0123456789ab";
    const mk = (a: string | null) => facts({ probe: { source: probe({ images: { [ref]: { id: ID, sizeBytes: 1, arch: a } } }), target: probe({ arch: "arm64" }) } });
    expect(evaluateFit(app({ localRefs: [ref] }), mk("amd64")).findings).toEqual([expect.objectContaining({ code: "arch_mismatch", details: { image: ref, imageArch: "amd64", targetArch: "arm64", reason: "local" } })]);
    expect(blockers(evaluateFit(app({ localRefs: [ref] }), mk("arm64")))).toEqual([]);
    expect(blockers(evaluateFit(app({ localRefs: [ref] }), mk(null)))).toEqual([]);
  });
  it("the hub's recorded architecture is the fallback when the daemon could not tell", () => {
    const ref = "localhost/tugra-exact/app-c1:0123456789ab";
    const f = facts({ server: { source: server("s1"), target: server("s2", { arch: "aarch64" }) }, probe: { source: probe({ images: { [ref]: { id: ID, sizeBytes: 1, arch: "amd64" } } }), target: probe({ arch: null }) } });
    expect(blockers(evaluateFit(app({ localRefs: [ref] }), f))).toEqual(["arch_mismatch"]);
  });
});

describe("rows 38, 43, 44, 47, 48: the image of a Git app", () => {
  const read = (branch: "ok" | "gone" | "auth" | "norepo" | "unknown", commit: "ok" | "gone" | "unknown" | "na" = "ok") => ({ state: "read" as const, check: { branch, commit } });
  const withRunning = (r: FitProbe["running"], over: Partial<FitFacts> = {}) => facts({ probe: { source: probe({ running: r }), target: probe() }, ...over });

  it("a running image that fits travels as it is: no git check is needed and nothing is built", () => {
    const r = evaluateFit(gitApp(), withRunning(running()));
    expect(r.image).toEqual({ mode: "carry", sizeBytes: GiB, buildHost: null });
    expect(warns(r)).toEqual(["running_image_carried"]);
    expect(blockers(r)).toEqual([]);
  });
  it("row 47: a deleted branch does not matter while an image runs, and blocks when nothing runs", () => {
    expect(blockers(evaluateFit(gitApp(), withRunning(running(), { git: read("gone") })))).toEqual([]);
    const r = evaluateFit(gitApp(), withRunning({ state: "none" }, { git: read("gone", "na") }));
    expect(r.findings).toEqual([expect.objectContaining({ code: "git_branch_missing", details: { branch: "main" } })]);
  });
  it("row 48: an expired token blocks when nothing runs; a hidden repository with stored credentials reads as the same (it may be missing)", () => {
    expect(evaluateFit(gitApp(), withRunning({ state: "none" }, { git: read("auth", "na") })).findings[0]).toMatchObject({ code: "git_auth_failed", details: { repoMayBeMissing: false } });
    expect(evaluateFit(gitApp({ hasGitCredentials: true }), withRunning({ state: "none" }, { git: read("norepo", "na") })).findings[0]).toMatchObject({ code: "git_auth_failed", details: { repoMayBeMissing: true } });
    expect(blockers(evaluateFit(gitApp(), withRunning({ state: "none" }, { git: read("norepo", "na") })))).toEqual(["git_repo_missing"]);
  });
  it("row 38: no running container and no commit left: blocked; a buildable commit is a warning that says why it is built", () => {
    expect(evaluateFit(gitApp(), withRunning({ state: "none" }, { git: read("ok", "gone") })).findings[0]).toMatchObject({ code: "git_commit_missing", details: { commit: "abcdef012345" } });
    const ok = evaluateFit(gitApp(), withRunning({ state: "none" }, { git: read("ok", "ok") }));
    expect(ok.image.mode).toBe("build");
    expect(ok.findings).toEqual([expect.objectContaining({ kind: "warning", code: "image_will_be_built", details: { reason: "not_running", buildHost: "target", commit: "abcdef012345" } })]);
    expect(blockers(evaluateFit(gitApp({ pinSha: null }), withRunning({ state: "none" }, { git: read("ok", "na") })))).toEqual([]);
  });
  it("an unreadable remote or an unrun check is never read as fine", () => {
    expect(blockers(evaluateFit(gitApp(), withRunning({ state: "none" }, { git: read("unknown", "na") })))).toEqual(["git_unverified"]);
    expect(blockers(evaluateFit(gitApp(), withRunning({ state: "none" }, { git: read("ok", "unknown") })))).toEqual(["git_unverified"]);
    expect(blockers(evaluateFit(gitApp(), withRunning({ state: "none" }, { git: { state: "failed" } })))).toEqual(["git_unverified"]);
    expect(blockers(evaluateFit(gitApp(), withRunning({ state: "none" }, { git: { state: "skipped" } })))).toEqual(["git_unverified"]);
    expect(blockers(evaluateFit(gitApp(), withRunning({ state: "unknown" }, { git: read("ok", "ok") })))).toEqual([]);
  });
  it("row 43: an image over the carry limit is rebuilt when the source allows it, else blocked with the sizes", () => {
    const big = running({ sizeBytes: 41 * GiB });
    const rebuilt = evaluateFit(gitApp(), withRunning(big, { git: read("ok", "ok") }));
    expect(rebuilt.findings[0]).toMatchObject({ kind: "warning", code: "image_will_be_built", details: { reason: "too_large" } });
    const stuck = evaluateFit(gitApp(), withRunning(big, { git: read("gone", "na") }));
    expect(blockers(stuck)).toEqual(["git_branch_missing", "image_too_large"]);
    expect(stuck.findings.find((x) => x.code === "image_too_large")!.details).toEqual({ sizeBytes: 41 * GiB, maxBytes: 40 * GiB });
    expect(carryBlock(running({ sizeBytes: 40 * GiB }), "amd64", 40 * GiB)).toBeNull();
  });
  it("row 44: a running image of the other architecture cannot be carried: rebuilt, or blocked", () => {
    const arm = running({ arch: "arm64" });
    const f = (git: FitFacts["git"]) => facts({ probe: { source: probe({ running: arm }), target: probe({ arch: "amd64" }) }, git });
    expect(evaluateFit(gitApp(), f(read("ok", "ok"))).findings[0]).toMatchObject({ code: "image_will_be_built", details: { reason: "arch" } });
    const stuck = evaluateFit(gitApp(), f(read("gone", "na")));
    expect(stuck.findings.find((x) => x.code === "arch_mismatch")!.details).toEqual({ image: "running", imageArch: "arm64", targetArch: "amd64", reason: "running" });
  });
  it("only a plain Git app built on its deploy server is judged here; image and compose apps never get git findings", () => {
    expect(evaluateFit(app({ source: "GIT", prebuildEligible: false }), withRunning({ state: "none" })).findings).toEqual([]);
    expect(evaluateFit(app(), withRunning({ state: "none" })).findings).toEqual([]);
  });
  it("a different Docker major on a carried image is a warning", () => {
    const f = facts({ probe: { source: probe({ docker: "29.0.0", running: running() }), target: probe({ docker: "27.3.1" }) } });
    expect(warns(evaluateFit(gitApp(), f))).toEqual(expect.arrayContaining(["docker_version_skew"]));
  });
});

describe("row 69: DNS-01", () => {
  it("an app that needs a DNS-01 certificate is blocked when the target has no DNS provider credentials; with them it passes", () => {
    const r = evaluateFit(app({ needsDns01: true }), facts());
    expect(r.findings).toEqual([expect.objectContaining({ code: "dns01_unavailable", details: { server: "s2" } })]);
    expect(evaluateFit(app({ needsDns01: true }), facts({ server: { source: server("s1"), target: server("s2", { dns01: true }) } })).findings).toEqual([]);
    expect(evaluateFit(app(), facts()).findings).toEqual([]);
  });
});

describe("inside a live move (the runner's re-check)", () => {
  it("only the host checks run: no registry, image or git verdict can abort a move that already started", () => {
    const f = facts({ live: true, git: { state: "failed" }, probe: { source: probe({ running: { state: "none" } }), target: probe({ registry: { "x/y:1": "gone" } }) } });
    expect(evaluateFit(gitApp({ registryRefs: ["x/y:1"] }), f).findings).toEqual([]);
    expect(blockers(evaluateFit(app(), facts({ live: true, probe: { source: probe(), target: probe({ docker: "19.3.0" }) } })))).toEqual(["docker_too_old"]);
  });
});


describe("decideImageStrategy: the one image decision (the preflight reports it, the runner can ask it)", () => {
  const run = (over: Record<string, unknown> = {}) => ({ state: "present", id: ID, sizeBytes: GiB, arch: "amd64", ...over }) as FitProbe["running"];
  const input = (over: Partial<ImageStrategyInput> = {}): ImageStrategyInput => ({ source: "GIT", prebuildEligible: true, running: run(), sourceArch: "amd64", targetArch: "amd64", sourceMemBytes: 16 * GiB, targetMemBytes: 16 * GiB, maxImageBytes: 40 * GiB, ...over });

  it("a running image of the target's platform travels as it is", () => {
    expect(decideImageStrategy(input())).toEqual({ mode: "carry", buildHost: null, why: null, sizeBytes: GiB });
  });

  it("cross-architecture: the running image is NOT carried and the build is on the TARGET, even when the source has the memory (an image built there cannot run on the target)", () => {
    const s = decideImageStrategy(input({ running: run({ arch: "amd64" }), targetArch: "arm64", sourceArch: "amd64", sourceMemBytes: 32 * GiB, targetMemBytes: 2 * GiB }));
    expect(s).toEqual({ mode: "build", buildHost: "target", why: "arch", sizeBytes: null });
    // the same pair on one CPU keeps the memory rule: a small target builds nothing, the source builds and the image travels
    expect(decideImageStrategy(input({ running: { state: "none" }, sourceMemBytes: 32 * GiB, targetMemBytes: 2 * GiB })).buildHost).toBe("source");
    expect(decideImageStrategy(input({ running: { state: "none" }, sourceMemBytes: 2 * GiB, targetMemBytes: 32 * GiB })).buildHost).toBe("target");
  });

  it("every reason an image does not travel", () => {
    expect(decideImageStrategy(input({ running: { state: "none" } })).why).toBe("not_running");
    expect(decideImageStrategy(input({ running: { state: "unknown" } })).why).toBe("unreadable");
    expect(decideImageStrategy(input({ running: run({ sizeBytes: 41 * GiB }) })).why).toBe("too_large");
    expect(decideImageStrategy(input({ running: undefined })).why).toBe("not_running");
  });

  // fail-closed. This used to carry the image when nobody could read an architecture; a carried
  // image of the wrong platform only fails once the app starts on the target, after the source stopped. Now it is built on the target.
  it("an architecture nobody could read never lets the image travel: it is built on the target (fail-closed)", () => {
    expect(decideImageStrategy(input({ sourceArch: null, targetArch: null, running: run({ arch: null }) }))).toEqual({ mode: "build", buildHost: "target", why: "platform_unknown", sizeBytes: null });
    expect(decideImageStrategy(input({ targetArch: null })).mode).toBe("build"); // the image is known, the target is not
    expect(decideImageStrategy(input({ running: run({ arch: null }) })).buildHost).toBe("target"); // the target is known, the image is not
  });

  it("when the unknown-platform image cannot be built again either, the move is refused with arch_unknown", () => {
    const f = facts({ probe: { source: probe({ running: running({ arch: null }) }), target: probe() }, git: { state: "read", check: { branch: "gone", commit: "na" } } });
    const r = evaluateFit(gitApp(), f);
    expect(r.findings.find((x) => x.code === "arch_unknown")).toMatchObject({ kind: "blocker", details: { imageArch: "unknown", targetArch: "amd64" } });
    const ok = evaluateFit(gitApp(), facts({ probe: { source: probe({ running: running({ arch: null }) }), target: probe() }, git: { state: "read", check: { branch: "ok", commit: "ok" } } }));
    expect(ok.findings[0]).toMatchObject({ code: "image_will_be_built", details: { reason: "platform_unknown", buildHost: "target" } });
  });

  it("image and compose apps are pulled by the target; a Git app built elsewhere is left to its deploy", () => {
    expect(decideImageStrategy(input({ source: "IMAGE" })).mode).toBe("pull");
    expect(decideImageStrategy(input({ source: "COMPOSE" })).mode).toBe("pull");
    expect(decideImageStrategy(input({ prebuildEligible: false })).mode).toBe("none");
  });

  it("the preflight's verdict IS this function's: same mode, same build host in the warning, same reason", () => {
    const f = facts({
      server: { source: server("s1", { memBytes: 32 * GiB }), target: server("s2", { arch: "arm64", memBytes: 2 * GiB }) },
      probe: { source: probe({ running: running({ arch: "amd64" }) }), target: probe({ arch: "arm64" }) },
      git: { state: "read", check: { branch: "ok", commit: "ok" } },
    });
    const r = evaluateFit(gitApp(), f);
    const strategy = decideImageStrategy({ source: "GIT", prebuildEligible: true, running: f.probe.source!.running, sourceArch: "amd64", targetArch: "arm64", sourceMemBytes: 32 * GiB, targetMemBytes: 2 * GiB, maxImageBytes: f.maxImageBytes });
    expect(r.image.mode).toBe(strategy.mode);
    expect(r.findings.find((x) => x.code === "image_will_be_built")!.details).toMatchObject({ reason: strategy.why, buildHost: strategy.buildHost });
    expect(strategy.buildHost).toBe("target");
  });
});

describe("git is a build tool", () => {
  const gitProbe = (running: FitProbe["running"]) => probe({ running, tools: { gunzip: true, awk: true, base64: true, mktemp: true, git: false } });
  const f = (running: FitProbe["running"], git: FitFacts["git"] = { state: "skipped" }) => facts({ needTools: { source: MOVE_EXTRA_TOOLS, target: [...MOVE_EXTRA_TOOLS, "git"] }, probe: { source: probe({ running }), target: gitProbe(null) }, git });

  it("a Git app whose running image travels does not need git on the target", () => {
    expect(evaluateFit(gitApp(), f(running())).missingTools.target).toEqual([]);
  });
  it("one that is built there does", () => {
    expect(evaluateFit(gitApp(), f({ state: "none" }, { state: "read", check: { branch: "ok", commit: "ok" } })).missingTools.target).toEqual(["git"]);
  });
  it("a compose stack cloned from Git always builds on the target: git is required", () => {
    expect(evaluateFit(app({ source: "COMPOSE" }), f(null)).missingTools.target).toEqual(["git"]);
  });
});

describe("registry reachability and platforms", () => {
  const ref = "registry.example.com:5000/team/app:1";
  const hub = { http: 200, curlExit: 0 };
  const withReg = (state: FitProbe["registry"][string], exit: number) => facts({ probe: { source: probe(), target: probe({ registry: { [ref]: state }, net: { hub, "registry.example.com:5000": { http: 0, curlExit: exit } } }) } });

  it("the port stays in the registry host", () => {
    expect(registryHostOf(ref)).toBe("registry.example.com:5000");
    expect(registryHostOf("ghcr.io/o/p:1")).toBe("ghcr.io");
    expect(registryHostOf("minio/minio:x")).toBe("registry-1.docker.io");
    expect(registryHostOf("nginx:1")).toBe("registry-1.docker.io");
    expect(registryHostOf("localhost:5000/a:1")).toBe("localhost:5000");
  });

  it("an image already on the target needs no curl: nothing is pulled", () => {
    expect(evaluateFit(app({ registryRefs: [ref] }), withReg("local", 28)).findings).toEqual([]);
  });

  it("curl fails but Docker's own manifest check worked: a warning, not a blocker (a mirror or an insecure-registry setting can be invisible to curl)", () => {
    const r = evaluateFit(app({ registryRefs: [ref] }), withReg("ok", 35));
    expect(blockers(r)).toEqual([]);
    expect(r.findings).toEqual([expect.objectContaining({ kind: "warning", code: "registry_unreachable", details: expect.objectContaining({ target: "registry.example.com:5000", curlExit: 35 }) })]);
  });

  it("curl fails AND Docker's manifest check could not ask either: still only warnings (neither is the daemon's own pull path, e.g. an insecure registry the daemon allows), never a block", () => {
    const r = evaluateFit(app({ registryRefs: [ref] }), withReg("unknown", 28));
    expect(blockers(r)).toEqual([]);
    expect(warns(r).sort()).toEqual(["registry_unreachable", "registry_unverified"]);
  });

  it("a registry that answered 'not allowed' is that image's blocker, not an unreachable registry", () => {
    expect(blockers(evaluateFit(app({ registryRefs: [ref] }), withReg("auth", 28)))).toEqual(["image_not_pullable"]);
  });

  it("the hub unreachable is still a blocker (the move's relay needs it)", () => {
    expect(blockers(evaluateFit(app(), facts({ probe: { source: probe(), target: probe({ net: { hub: { http: 0, curlExit: 28 } } }) } })))).toEqual(["target_unreachable"]);
  });

  it("a single manifest (platform unknown) is reported apart from a confirmed platform, and never blocks", () => {
    const r = evaluateFit(app({ registryRefs: [ref] }), withReg("platform_unknown", 0));
    expect(r.findings).toEqual([expect.objectContaining({ kind: "warning", code: "image_platform_unknown", details: { image: ref } })]);
    expect(evaluateFit(app({ registryRefs: [ref] }), withReg("ok", 0)).findings).toEqual([]);
  });
});

describe("a live re-check keeps the accepted image in the disk need", () => {
  it("the verdict the move was accepted with is returned, not reset to none", () => {
    const r = evaluateFit(gitApp(), facts({ live: true, acceptedImage: { mode: "carry", sizeBytes: 12 * GiB } }));
    expect(r.image).toEqual({ mode: "carry", sizeBytes: 12 * GiB });
    expect(evaluateFit(gitApp(), facts({ live: true })).image).toEqual({ mode: "none", sizeBytes: null, buildHost: null });
  });
});

describe("git credentials: the build's precedence", () => {
  it("a linked git source's token replaces the app's own, even an empty one (an ssh repository uses its key); without a source the app's token", () => {
    expect(pickGitToken({ appToken: "app", sourceToken: "source", hasSource: true })).toBe("source");
    expect(pickGitToken({ appToken: "app", sourceToken: "", hasSource: true })).toBeNull();
    expect(pickGitToken({ appToken: "app", sourceToken: null, hasSource: false })).toBe("app");
    expect(pickGitToken({ appToken: null, sourceToken: null, hasSource: false })).toBeNull();
  });
});


describe("a live re-check judges the tools of the path the move was ACCEPTED with", () => {
  const live = (accepted: FitFacts["acceptedImage"] | undefined, tools: { source?: boolean; target?: boolean }, extra: Partial<FitFacts> = {}, targetImages: FitProbe["images"] = {}) =>
    facts({
      live: true,
      ...(accepted ? { acceptedImage: accepted } : {}),
      needTools: { source: [...MOVE_EXTRA_TOOLS, "git"], target: [...MOVE_EXTRA_TOOLS, "git"] },
      probe: {
        source: probe({ tools: { gunzip: true, awk: true, base64: true, mktemp: true, git: tools.source ?? false } }),
        target: probe({ tools: { gunzip: true, awk: true, base64: true, mktemp: true, git: tools.target ?? false }, images: targetImages }),
      },
      ...extra,
    });
  const missing = (f: FitFacts, a: FitApp = gitApp()) => evaluateFit(a, f).missingTools;

  it("an accepted carry with no git on the target passes: the live reads do not inspect the running image, so the strategy is not recomputed from them", () => {
    expect(missing(live({ mode: "carry", sizeBytes: GiB }, { target: false }))).toEqual({ source: [], target: [] });
  });

  it("a build on the SOURCE needs git on the source only", () => {
    expect(missing(live({ mode: "build", sizeBytes: null, buildHost: "source" }, { source: true, target: false }))).toEqual({ source: [], target: [] });
    expect(missing(live({ mode: "build", sizeBytes: null, buildHost: "source" }, { source: false, target: true }))).toEqual({ source: ["git"], target: [] });
  });

  it("a build on the target needs git on the target; a staged image already there is adopted and needs none", () => {
    expect(missing(live({ mode: "build", sizeBytes: null, buildHost: "target" }, { target: false }))).toEqual({ source: [], target: ["git"] });
    const staged = gitApp({ stagedRef: "tugra_c1:pre0123456789ab" });
    const present = { "tugra_c1:pre0123456789ab": { id: ID, sizeBytes: GiB, arch: "amd64" } };
    expect(missing(live({ mode: "build", sizeBytes: null, buildHost: "target" }, { target: false }, {}, present), staged)).toEqual({ source: [], target: [] });
    expect(missing(live({ mode: "build", sizeBytes: null, buildHost: "target" }, { target: false }, {}, { "tugra_c1:pre0123456789ab": null }), staged).target).toEqual(["git"]);
  });

  it("a move whose plan has no image verdict (started before this existed) is never failed for git", () => {
    expect(missing(live(undefined, { target: false }))).toEqual({ source: [], target: [] });
  });

  it("the verdict at the start still comes from the strategy: git where the build is", () => {
    const f = facts({ needTools: { source: [...MOVE_EXTRA_TOOLS, "git"], target: [...MOVE_EXTRA_TOOLS, "git"] }, probe: { source: probe({ running: { state: "none" }, tools: { gunzip: true, awk: true, base64: true, mktemp: true, git: true } }), target: probe({ tools: { gunzip: true, awk: true, base64: true, mktemp: true, git: false } }) }, git: { state: "read", check: { branch: "ok", commit: "ok" } } });
    expect(missing(f)).toEqual({ source: [], target: ["git"] });
  });

  it("the plan carries the build host so a later look can use it", () => {
    const f = facts({ probe: { source: probe({ running: { state: "none" } }), target: probe() }, git: { state: "read", check: { branch: "ok", commit: "ok" } } });
    expect(evaluateFit(gitApp(), f).image).toEqual({ mode: "build", sizeBytes: null, buildHost: "target" });
  });
});

describe("credentials are read the way the build reads them", () => {
  it("an unreadable blob is no credential, not an error", () => {
    const decrypt = (s: string): string => {
      if (s === "BAD") throw new Error("cannot decrypt");
      return `plain:${s}`;
    };
    expect(tolerantDecrypt(decrypt, "tok")).toBe("plain:tok");
    expect(tolerantDecrypt(decrypt, "BAD")).toBeNull();
    expect(tolerantDecrypt(decrypt, null)).toBeNull();
    expect(tolerantDecrypt(decrypt, "")).toBeNull();
  });
});
