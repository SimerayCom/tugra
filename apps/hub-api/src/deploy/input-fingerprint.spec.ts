import { consumesCommitIdentity, deployInputFingerprint, liveDeploymentOf, VOLATILE_APP_COLUMNS } from "./input-fingerprint";

const app = { id: "a1", source: "GIT", gitUrl: "https://github.com/acme/web.git", gitBranch: "main", buildType: "DOCKERFILE", dockerfilePath: "Dockerfile", sourceCommitMode: "OFF", status: "RUNNING", env: {} };
const inputs: { env: Record<string, string>; buildArgs: Record<string, string>; buildSecrets: Record<string, string>; envMeta?: unknown; serviceDomains: unknown[] } = { env: { A: "1" }, buildArgs: { B: "2" }, buildSecrets: { S: "secret-value" }, serviceDomains: [] };
const fp = (a: Record<string, unknown> = app, i = inputs) => deployInputFingerprint(a, i).fingerprint;

describe("deployInputFingerprint", () => {
  it("is a SHA-256 that holds no value of its inputs, and is the same for the same inputs whatever the key order", () => {
    const f = fp();
    expect(f).toMatch(/^[0-9a-f]{64}$/);
    expect(f).not.toContain("secret-value");
    expect(fp({ ...app }, { ...inputs, env: { A: "1" } })).toBe(f);
    expect(fp({ env: {}, status: "RUNNING", id: "a1", gitBranch: "main", buildType: "DOCKERFILE", dockerfilePath: "Dockerfile", sourceCommitMode: "OFF", gitUrl: app.gitUrl, source: "GIT" })).toBe(f);
    expect(fp(app, { ...inputs, env: { A: "1", ZZ: undefined as unknown as string } })).toBe(fp(app, { ...inputs, env: { A: "1" } })); // an undefined key is no key
  });

  it("changes with every input a deploy is built or run from", () => {
    const base = fp();
    const seen = new Set<string>([base]);
    const variants: Array<[string, Record<string, unknown>, Partial<typeof inputs>?]> = [
      ["dockerfile", { dockerfilePath: "Dockerfile.b" }],
      ["build context", { baseDirectory: "apps/web" }],
      ["inline dockerfile", { inlineDockerfile: "FROM scratch" }],
      ["branch", { gitBranch: "release" }],
      ["pin", { gitCommit: "a".repeat(40) }],
      ["compose file", { composeFile: "services: {}" }],
      ["env flags", { injectEnvAsBuildArgs: true }],
      ["alias tag", { pushImageTag: "latest" }],
      ["image name", { pushImageName: "web" }],
      ["port", { containerPort: 8080 }],
      ["env", {}, { env: { A: "2" } }],
      ["added env", {}, { env: { A: "1", C: "3" } }],
      ["build arg", {}, { buildArgs: { B: "3" } }],
      ["build secret", {}, { buildSecrets: { S: "other" } }],
      ["env flags meta", {}, { envMeta: { A: { buildTime: true } } }],
      ["service domain", {}, { serviceDomains: [{ service: "web", hostname: "a.example.com" }] }],
    ];
    for (const [name, over, extra] of variants) {
      const f = fp({ ...app, ...over }, { ...inputs, ...extra });
      expect([name, f === base]).toEqual([name, false]);
      expect([name, seen.has(f)]).toEqual([name, false]); // and no two variants collide
      seen.add(f);
    }
  });

  it("does not change with what moves by itself", () => {
    for (const k of VOLATILE_APP_COLUMNS) expect([k, fp({ ...app, [k]: "x-" + k })]).toEqual([k, fp()]);
    expect(fp({ ...app, status: "FAILED" })).toBe(fp());
  });

  it("tells whether a deploy consumes the commit's identity", () => {
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "RUNTIME" })).toBe(true);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "BUILD" })).toBe(true);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "OFF" })).toBe(false);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: null })).toBe(false);
    expect(consumesCommitIdentity({ source: "IMAGE", sourceCommitMode: "RUNTIME" })).toBe(false);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "OFF", pushToRegistry: true, pushImageTag: "{branch}-{sha}" })).toBe(true);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "OFF", pushToRegistry: false, pushImageTag: "{sha}" })).toBe(false);
    expect(deployInputFingerprint({ ...app, sourceCommitMode: "RUNTIME" }, inputs).commitBound).toBe(true);
    expect(deployInputFingerprint(app, inputs).commitBound).toBe(false);
  });
});

describe("liveDeploymentOf", () => {
  const d = (id: string, created: number, live: number | null) => ({ id, createdAt: new Date(created), liveAt: live === null ? null : new Date(live) });
  it("is the one that went live last, whatever the creation order", () => {
    expect(liveDeploymentOf([d("rollback", 3, 4), d("queued-B", 2, 9), d("A", 1, 1)])?.id).toBe("queued-B");
    expect(liveDeploymentOf([d("rollback", 3, 4), d("queued-B", 2, 3), d("A", 1, 1)])?.id).toBe("rollback");
  });
  it("counts a row without liveAt from its creation, and breaks a tie by creation", () => {
    expect(liveDeploymentOf([d("old", 10, null), d("new", 2, 5)])?.id).toBe("old");
    expect(liveDeploymentOf([d("x", 1, 5), d("y", 2, 5)])?.id).toBe("y");
  });
  it("is null for no rows", () => expect(liveDeploymentOf([])).toBeNull());
});
