import { consumesCommitIdentity, dispatchedSpecHash, dockerfileUsesGitContext, fingerprintColumnsMatch, revisionHash, stableAppRow, VOLATILE_APP_COLUMNS } from "./input-fingerprint";

const app = { id: "a1", source: "GIT", gitUrl: "https://github.com/acme/web.git", gitBranch: "main", buildType: "DOCKERFILE", dockerfilePath: "Dockerfile", sourceCommitMode: "OFF", status: "RUNNING", env: {} };
const spec = { id: "a1", source: "GIT", env: { A: "1" }, buildArgs: { B: "2" }, buildSecrets: { S: "secret-value" }, registryPush: { tag: "reg.example.com/acme/tugra_a1:dep9", auth: { user: "u", token: "t" } }, markNonce: "n".repeat(32), gitToken: "ghs_tokenA", buildDiskNeedBytes: 5, customLabelsScrub: true };
const h = (a: Record<string, unknown> = app, s: object = spec, dep = "dep9", dom: unknown[] = []) => dispatchedSpecHash(a, s, dep, dom);

describe("dispatchedSpecHash: the app columns it covered", () => {
  it("a hub release that adds an app column changes the fingerprint AND its column tag, so a reader can tell it from an app change", () => {
    const before = h().fingerprint;
    const withNewColumn = h({ ...app, cloudflareAop: false }).fingerprint; // the same app after an upgrade that added a column
    const changedApp = h({ ...app, gitBranch: "dev" }).fingerprint; // the app itself changed
    expect(withNewColumn).not.toBe(before);
    expect(fingerprintColumnsMatch(before, withNewColumn)).toBe(false); // another column set: not comparable
    expect(fingerprintColumnsMatch(before, changedApp)).toBe(true); // same columns: a real comparison
    expect(changedApp).not.toBe(before);
  });
  it("a fingerprint recorded by an older hub (no column tag) is never comparable", () => {
    expect(fingerprintColumnsMatch("a".repeat(64), h().fingerprint)).toBe(false);
    expect(fingerprintColumnsMatch("", h().fingerprint)).toBe(false);
  });
});

describe("dispatchedSpecHash", () => {
  it("is a SHA-256 of the dispatched spec that holds no value of it, the same whatever the key order", () => {
    const f = h().fingerprint;
    expect(f).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{8}$/);
    expect(f).not.toContain("secret-value");
    expect(h({ ...app }, { ...spec, env: { A: "1" } }).fingerprint).toBe(f);
    expect(h({ env: {}, status: "RUNNING", id: "a1", gitBranch: "main", buildType: "DOCKERFILE", dockerfilePath: "Dockerfile", sourceCommitMode: "OFF", gitUrl: app.gitUrl, source: "GIT" }).fingerprint).toBe(f);
  });

  it("normalises out what differs per invocation: the nonce, the build disk need, the git token, the label-scrub flag, the move overrides and the deployment id in tags", () => {
    const f = h().fingerprint;
    expect(h(app, { ...spec, markNonce: "z".repeat(32), gitToken: "ghs_tokenB", buildDiskNeedBytes: 99, buildMemoryLimitMb: 2048, customLabelsScrub: false, prebuilt: { version: "v", sha: "s" } }).fingerprint).toBe(f);
    // the same spec rendered for a push under another deployment id hashes like the dispatched one
    expect(h(app, { ...spec, registryPush: { tag: "reg.example.com/acme/tugra_a1:skipcheck0000", auth: { user: "u", token: "t" } } }, "skipcheck0000").fingerprint).toBe(f);
  });

  it("changes with every part of the spec a deploy is built and run from", () => {
    const base = h().fingerprint;
    const seen = new Set<string>([base]);
    const variants: Array<[string, Record<string, unknown>, Record<string, unknown>, unknown[]?]> = [
      ["dockerfile", { dockerfilePath: "Dockerfile.b" }, {}],
      ["build context", { baseDirectory: "apps/web" }, {}],
      ["inline dockerfile", { inlineDockerfile: "FROM scratch" }, {}],
      ["branch", { gitBranch: "release" }, {}],
      ["pin", { gitCommit: "a".repeat(40) }, {}],
      ["compose file", { composeFile: "services: {}" }, {}],
      ["env flags", { injectEnvAsBuildArgs: true }, {}],
      ["port", { containerPort: 8080 }, {}],
      ["env", {}, { env: { A: "2" } }],
      ["added env", {}, { env: { A: "1", C: "3" } }],
      ["build arg", {}, { buildArgs: { B: "3" } }],
      ["build secret", {}, { buildSecrets: { S: "other" } }],
      ["env flags meta", {}, { envMeta: { A: { buildTime: true } } }],
      ["registry destination", {}, { registryPush: { tag: "other.example.com/acme/tugra_a1:dep9", auth: { user: "u", token: "t" } } }],
      ["registry credential", {}, { registryPush: { tag: "reg.example.com/acme/tugra_a1:dep9", auth: { user: "u", token: "t2" } } }],
      ["certificate resolver", {}, { customCertResolver: "myresolver" }],
      ["dns challenge", {}, { certType: "le-dns", dnsPerHost: true }],
      ["service domain", {}, {}, [{ service: "web", hostname: "a.example.com" }]],
    ];
    for (const [name, appOver, specOver, dom] of variants) {
      const f = h({ ...app, ...appOver }, { ...spec, ...specOver }, "dep9", dom).fingerprint;
      expect([name, f === base]).toEqual([name, false]);
      expect([name, seen.has(f)]).toEqual([name, false]);
      seen.add(f);
    }
  });

  it("does not change with what moves by itself, or with cosmetic columns", () => {
    for (const k of VOLATILE_APP_COLUMNS) expect([k, h({ ...app, [k]: "x-" + k }).fingerprint]).toEqual([k, h().fingerprint]);
    expect(stableAppRow({ ...app, status: "FAILED", servingDeploymentId: "d1" })).toEqual(stableAppRow(app));
  });

  it("tells whether a deploy consumes the commit's identity", () => {
    expect(h({ ...app, sourceCommitMode: "RUNTIME" }).commitBound).toBe(true);
    expect(h(app).commitBound).toBe(false);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "BUILD" })).toBe(true);
    expect(consumesCommitIdentity({ source: "IMAGE", sourceCommitMode: "RUNTIME" })).toBe(false);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "OFF", pushToRegistry: true, pushImageTag: "{branch}-{sha}" })).toBe(true);
    expect(consumesCommitIdentity({ source: "GIT", sourceCommitMode: "OFF", pushToRegistry: false, pushImageTag: "{sha}" })).toBe(false);
  });
});

describe("dockerfileUsesGitContext (an inline Dockerfile whose use of the context can bring .git in, or is not known)", () => {
  const uses = (t: string | null) => dockerfileUsesGitContext(t);
  it("whole-context and .git sources, in every spelling", () => {
    for (const t of ["COPY . /app", "COPY ./ /app/", "COPY * /app", "COPY .git /g", "COPY ./.git /g", "ADD . /app", "copy . /app", "COPY --chown=1:1 . /app", "COPY --link . /app", "COPY src/.. /a"]) expect([t, uses(`FROM node\n${t}\n`)]).toEqual([t, true]);
  });
  it("the JSON (exec) form, compact or spaced", () => {
    for (const t of ['COPY [".","/app"]', 'COPY [ ".", "/app" ]', 'ADD [".git", "/g"]', 'COPY ["./", "/app/"]', 'COPY ["src", ".", "/app/"]']) expect([t, uses(t)]).toEqual([t, true]);
    expect(uses('COPY ["package.json", "/app/"]')).toBe(false);
    expect(uses('COPY ["package.json", "yarn.lock", "/app/"]')).toBe(false);
  });
  it("what cannot be told counts as reading the context: a variable, a glob, a heredoc, a bind mount, broken JSON", () => {
    for (const t of ["COPY $SRC /app", "COPY ${SRC}/x /app", "COPY src/*.js /app", "COPY <<EOF /app/f\nhi\nEOF", "RUN --mount=type=bind,target=/ctx cat /ctx/x", 'COPY ["a", ', "COPY onlyonearg", "COPY /abs/path /app"]) expect([t, uses(t)]).toEqual([t, true]);
  });
  it("explicit paths, other stages and ordinary instructions are not", () => {
    expect(uses("FROM node\nWORKDIR /app\nCOPY package.json yarn.lock ./\nCOPY ./src ./src\nRUN yarn install\nCOPY --from=build /out /app\nCMD node x")).toBe(false);
    expect(uses("FROM a AS b\nCOPY --from=b . /x\n")).toBe(false);
    expect(uses("# COPY . /app\nFROM node\n")).toBe(false);
    expect(uses("")).toBe(false);
    expect(uses(null)).toBe(false);
    expect(uses("ADD https://example.com/x.tgz /x")).toBe(false);
  });
  it("a continued line is one instruction", () => {
    expect(uses("COPY package.json \\\n  . /app")).toBe(true);
  });
});

describe("revisionHash", () => {
  it("is stable for equal parts and differs for any change", () => {
    expect(revisionHash({ a: 1, b: [2] })).toBe(revisionHash({ b: [2], a: 1 }));
    expect(revisionHash({ a: 1 })).not.toBe(revisionHash({ a: 2 }));
  });
});
