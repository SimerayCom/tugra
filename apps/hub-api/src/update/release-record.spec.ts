import { randomBytes } from "node:crypto";
import { buildChannelEntry } from "./manifest-merge";
import { buildReleaseRecord, canonicalizeReleaseRecord, signReleaseRecord, verifyReleaseRecord, ReleaseRecordError } from "./release-record";

const hex = (c: string) => c.repeat(64);
const COMMIT = "a".repeat(40);
const entry = (over: Record<string, unknown> = {}) =>
  buildChannelEntry({
    version: "0.1.0-beta.98",
    hubImage: "ghcr.io/simeraycom/tugra-hub:0.1.0-beta.98",
    webImage: "ghcr.io/simeraycom/tugra-web:0.1.0-beta.98",
    imageDigests: { hub: `sha256:${hex("1")}`, web: hex("2"), updater: hex("3"), agent: hex("4") },
    agentSha256: { amd64: hex("5"), arm64: hex("6") },
    hostFilesDigest: hex("7"),
    publishedAt: "2026-12-19T10:00:00Z",
    changelogUrl: "https://github.com/SimerayCom/tugra/releases/tag/v0.1.0-beta.98",
    ...over,
  });
const seed = randomBytes(32).toString("base64");

describe("release-record: one permanent signed record per release", () => {
  it("records the version, channel, commit, every image digest and the host files digest, and nothing that changes on a re-run", () => {
    const r = buildReleaseRecord(entry(), "beta", COMMIT);
    expect(r).toEqual({
      schema: "tugra-release v1",
      version: "0.1.0-beta.98",
      channel: "beta",
      commit: COMMIT,
      hubImage: "ghcr.io/simeraycom/tugra-hub:0.1.0-beta.98",
      webImage: "ghcr.io/simeraycom/tugra-web:0.1.0-beta.98",
      imageDigests: { hub: hex("1"), web: hex("2"), updater: hex("3"), agent: hex("4") },
      agentSha256: { amd64: hex("5"), arm64: hex("6") },
      hostFilesDigest: hex("7"),
      changelogUrl: "https://github.com/SimerayCom/tugra/releases/tag/v0.1.0-beta.98",
    });
    // the canonical form has sorted keys and is the same for the same record
    const a = canonicalizeReleaseRecord(r);
    expect(a).toBe(canonicalizeReleaseRecord({ ...r }));
    expect(Object.keys(JSON.parse(a))).toEqual([...Object.keys(JSON.parse(a))].sort());
  });

  it("refuses a release without all four image digests, without its host files digest, or with a commit that is not a full id", () => {
    expect(() => buildReleaseRecord(entry({ imageDigests: { hub: hex("1"), web: hex("2") } }), "beta", COMMIT)).toThrow(/updater/);
    expect(() => buildReleaseRecord(entry({ hostFilesDigest: undefined }), "beta", COMMIT)).toThrow(/hostFilesDigest/);
    expect(() => buildReleaseRecord(entry(), "beta", "abc123")).toThrow(/commit/);
    expect(() => buildReleaseRecord(entry(), "", COMMIT)).toThrow(/channel/);
  });

  it("signs, and the signature verifies against the derived key; the record read back is the one written", () => {
    const signed = signReleaseRecord(buildReleaseRecord(entry(), "beta", COMMIT), seed);
    expect(verifyReleaseRecord(signed.body, signed.sig, signed.publicKeyB64, "0.1.0-beta.98")).toMatchObject({ version: "0.1.0-beta.98", commit: COMMIT });
  });

  it("refuses a changed byte, another key, another version or a record of another shape", () => {
    const signed = signReleaseRecord(buildReleaseRecord(entry(), "beta", COMMIT), seed);
    expect(() => verifyReleaseRecord(signed.body.replace(hex("1"), hex("9")), signed.sig, signed.publicKeyB64, "0.1.0-beta.98")).toThrow(ReleaseRecordError);
    const other = signReleaseRecord(buildReleaseRecord(entry(), "beta", COMMIT), randomBytes(32).toString("base64"));
    expect(() => verifyReleaseRecord(signed.body, signed.sig, other.publicKeyB64, "0.1.0-beta.98")).toThrow(/signature/);
    expect(() => verifyReleaseRecord(signed.body, signed.sig, signed.publicKeyB64, "0.1.0-beta.97")).toThrow(/version/);
    const odd = signReleaseRecord({ ...buildReleaseRecord(entry(), "beta", COMMIT), schema: "something else" } as never, seed);
    expect(() => verifyReleaseRecord(odd.body, odd.sig, odd.publicKeyB64, "0.1.0-beta.98")).toThrow(/shape/);
  });
});
