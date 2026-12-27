import { spawnSync } from "node:child_process";
import { createHash, createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opensslVerifiesEd25519 } from "./testing/signed-release-stand-in";

/**
 * Drives the REAL scripts/lib/provenance.sh with a real openssl: once against the published attestation of a release of ours (the pinned
 * Sigstore roots must verify it), and against a small stand-in Sigstore (own CA, own log key) for everything that must be refused.
 * Needs OpenSSL 3, like the updater image and CI have; macOS' LibreSSL cannot check any of this.
 */
const LIB = join(__dirname, "..", "..", "..", "..", "scripts", "lib");
const REAL = { file: join(__dirname, "testing", "provenance-hub-beta105.sigstore.json"), image: "ghcr.io/simeraycom/tugra-hub", version: "0.1.0-beta.105", digest: "abb98017777165223ac9fa8352932d8072f4e8c730160257a3c9f05a24397e55" };
const WORKFLOW = "https://github.com/SimerayCom/tugra/.github/workflows/release.yml";
const ISSUER = "https://token.actions.githubusercontent.com";
const D = (c: string) => c.repeat(64);
const sha256 = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const b64 = (b: string | Buffer) => Buffer.from(b).toString("base64");

const suite = opensslVerifiesEd25519() ? describe : describe.skip;

suite("scripts/lib/provenance.sh", () => {
  let dir: string;
  beforeAll(() => (dir = mkdtempSync(join(tmpdir(), "provenance-"))));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const bash = (body: string, args: string[] = [], env: Record<string, string> = {}) => {
    const r = spawnSync("bash", ["-c", `log() { :; }; . "${LIB}/snapshot.sh"; . "${LIB}/hostfiles.sh"; . "${LIB}/provenance.sh"; ${body}`, "x", ...args], { encoding: "utf8", env: { ...process.env, ...env } as NodeJS.ProcessEnv });
    return r.stdout.trim() || `no output: ${r.stderr}`;
  };
  const verify = (file: string, image: string, digest: string, version: string, pre = "") => bash(`${pre} pv_verify_bundle "$1" "$2" "$3" "$4" && echo proven || echo "refused: $PV_ERROR"`, [file, image, digest, version]);

  describe("a published attestation of ours, against the pinned Sigstore roots", () => {
    it("is proven", () => expect(verify(REAL.file, REAL.image, REAL.digest, REAL.version)).toBe("proven"));
    it("proves nothing about another digest, image or version", () => {
      expect(verify(REAL.file, REAL.image, D("a"), REAL.version)).toBe("refused: it describes another image");
      expect(verify(REAL.file, "ghcr.io/simeraycom/tugra-web", REAL.digest, REAL.version)).toBe("refused: it describes another image");
      expect(verify(REAL.file, REAL.image, REAL.digest, "0.1.0-beta.106")).toMatch(/^refused: it was made by .*@refs\/tags\/v0\.1\.0-beta\.105, not by/);
    });
    it("a payload edited to name another digest is refused", () => {
      const b = JSON.parse(readFileSync(REAL.file, "utf8")) as { dsseEnvelope: { payload: string } };
      b.dsseEnvelope.payload = b64(Buffer.from(b.dsseEnvelope.payload, "base64").toString("utf8").replace(REAL.digest, D("a")));
      const f = join(dir, "edited.json");
      writeFileSync(f, JSON.stringify(b));
      expect(verify(f, REAL.image, D("a"), REAL.version)).toBe("refused: the transparency log entry is about something else");
    });
    it("the pinned log id is the hash of the pinned log key", () => {
      const [key, id] = bash('echo "$PV_REKOR_KEY $PV_REKOR_LOG_ID"').split(" ");
      expect(sha256(Buffer.from(key, "base64"))).toBe(id);
    });
  });

  describe("a stand-in Sigstore", () => {
    const VERSION = "0.2.0";
    const IMAGE = "ghcr.io/simeraycom/tugra-hub";
    const now = Math.floor(Date.now() / 1000);
    let logged: number; // a moment the certificates below are valid at: read once they exist
    let roots: string; // shell that swaps the pinned roots for ours
    let rekor: KeyObject;
    let logId: string;
    const file = (n: string) => join(dir, n);
    const openssl = (...args: string[]) => {
      const r = spawnSync("openssl", args, { encoding: "utf8", cwd: dir });
      if (r.status !== 0) throw new Error(`openssl ${args[0]}: ${r.stderr}`);
    };
    const der = (pem: string) => readFileSync(file(pem), "utf8").replace(/-----[^-]+-----|\s/g, "");

    /** A certificate signed by `ca` (itself when omitted). */
    const cert = (name: string, ext: string, ca?: string) => {
      writeFileSync(file(`${name}.ext`), ext);
      openssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", `${name}.key`);
      openssl("req", "-new", "-key", `${name}.key`, "-subj", `/O=stand-in/CN=${name}`, "-out", `${name}.csr`);
      openssl("x509", "-req", "-in", `${name}.csr`, "-days", "2", "-set_serial", String(1 + Math.floor(Math.random() * 1e9)), "-extfile", `${name}.ext`, ...(ca ? ["-CA", `${ca}.pem`, "-CAkey", `${ca}.key`] : ["-signkey", `${name}.key`]), "-out", `${name}.pem`);
    };
    const leafExt = (uri: string, issuer = ISSUER) => `keyUsage=critical,digitalSignature\nextendedKeyUsage=codeSigning\nsubjectAltName=critical,URI:${uri}\n1.3.6.1.4.1.57264.1.1=DER:${Buffer.from(issuer).toString("hex")}\n`;

    beforeAll(() => {
      const caExt = "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n";
      cert("root", caExt);
      cert("inter", caExt, "root");
      cert("rogue", caExt);
      cert("tag", leafExt(`${WORKFLOW}@refs/tags/v${VERSION}`), "inter");
      cert("main", leafExt(`${WORKFLOW}@refs/heads/main`), "inter");
      cert("branch", leafExt(`${WORKFLOW}@refs/heads/feature`), "inter");
      cert("otherwf", leafExt(`https://github.com/SimerayCom/tugra/.github/workflows/ci.yml@refs/tags/v${VERSION}`), "inter");
      cert("fork", leafExt(`https://github.com/someone/tugra/.github/workflows/release.yml@refs/tags/v${VERSION}`), "inter");
      cert("person", leafExt(`${WORKFLOW}@refs/tags/v${VERSION}`, "https://accounts.example.com"), "inter");
      cert("rogueleaf", leafExt(`${WORKFLOW}@refs/tags/v${VERSION}`), "rogue");
      const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      rekor = pair.privateKey;
      const pub = pair.publicKey.export({ format: "der", type: "spki" }) as Buffer;
      logId = sha256(pub);
      roots = `PV_FULCIO_ROOT="${der("root.pem")}"; PV_FULCIO_INTERMEDIATE="${der("inter.pem")}"; PV_REKOR_KEY="${b64(pub)}"; PV_REKOR_LOG_ID="${logId}";`;
      logged = Math.floor(Date.now() / 1000) + 1;
    });

    interface Opts {
      leaf?: string;
      image?: string;
      digest?: string;
      at?: number;
      predicateType?: string;
      signWith?: string;
      logKey?: KeyObject;
      loggedPayload?: string;
      loggedCert?: string;
      dropSet?: boolean;
    }
    const bundle = (o: Opts = {}) => {
      const leaf = o.leaf ?? "tag";
      const payload = JSON.stringify({ _type: "https://in-toto.io/Statement/v1", subject: [{ name: o.image ?? IMAGE, digest: { sha256: o.digest ?? D("a") } }], predicateType: o.predicateType ?? "https://slsa.dev/provenance/v1", predicate: {} });
      const type = "application/vnd.in-toto+json";
      const sig = createSign("sha256").update(`DSSEv1 ${type.length} ${type} ${Buffer.byteLength(payload)} ${payload}`).sign(readFileSync(file(`${o.signWith ?? leaf}.key`), "utf8")).toString("base64");
      const body = b64(JSON.stringify({ apiVersion: "0.0.1", kind: "dsse", spec: { envelopeHash: { algorithm: "sha256", value: D("0") }, payloadHash: { algorithm: "sha256", value: sha256(o.loggedPayload ?? payload) }, signatures: [{ signature: sig, verifier: b64(readFileSync(file(`${o.loggedCert ?? leaf}.pem`))) }] } }));
      const at = o.at ?? logged;
      const set = createSign("sha256").update(`{"body":"${body}","integratedTime":${at},"logID":"${logId}","logIndex":7}`).sign(o.logKey ?? rekor).toString("base64");
      return JSON.stringify({
        mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
        verificationMaterial: { certificate: { rawBytes: der(`${leaf}.pem`) }, tlogEntries: [{ logIndex: "7", logId: { keyId: b64(Buffer.from(logId, "hex")) }, integratedTime: String(at), ...(o.dropSet ? {} : { inclusionPromise: { signedEntryTimestamp: set } }), canonicalizedBody: body }] },
        dsseEnvelope: { payload: b64(payload), payloadType: type, signatures: [{ sig }] },
      });
    };
    const check = (o: Opts = {}) => {
      writeFileSync(file("b.json"), bundle(o));
      return verify(file("b.json"), IMAGE, D("a"), VERSION, roots);
    };

    it("the release workflow run for the tag, or dispatched on main, is proven", () => {
      expect(check()).toBe("proven");
      expect(check({ leaf: "main" })).toBe("proven");
    });
    it.each<[string, Opts, RegExp]>([
      ["another branch", { leaf: "branch" }, /not by Tugra's release workflow/],
      ["another workflow of the repository", { leaf: "otherwf" }, /not by Tugra's release workflow/],
      ["a fork", { leaf: "fork" }, /made by https:\/\/github\.com\/someone/],
      ["an identity GitHub Actions did not vouch for", { leaf: "person" }, /does not come from GitHub Actions/],
      ["a certificate of another authority", { leaf: "rogueleaf" }, /not issued by Sigstore/],
      ["a use after the certificate expired", { at: now + 10 * 86_400 }, /not issued by Sigstore/],
      ["a use before the certificate existed", { at: now - 10 * 86_400 }, /not issued by Sigstore/],
      ["a log entry the log did not sign", { logKey: generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey }, /transparency log's signature/],
      ["no log entry promise", { dropSet: true }, /not an attestation this check understands/],
      ["a log entry about another payload", { loggedPayload: "{}" }, /about something else/],
      ["a log entry about another certificate", { loggedCert: "main" }, /about something else/],
      ["a statement signed by another key", { signWith: "main" }, /its signature does not verify/],
      ["another image", { image: "ghcr.io/simeraycom/tugra-web" }, /describes another image/],
      ["another digest", { digest: D("b") }, /describes another image/],
      ["another kind of statement", { predicateType: "https://example.com/other" }, /describes another image/],
    ])("%s is refused", (_n, o, why) => expect(check(o)).toMatch(why));
    it("something that is no bundle is refused", () => {
      for (const junk of ["", "{}", "[]", "not json", '{"dsseEnvelope":{"payload":"%%%"}}']) {
        writeFileSync(file("junk.json"), junk);
        expect(verify(file("junk.json"), IMAGE, D("a"), VERSION, roots)).toBe("refused: it is not an attestation this check understands");
      }
    });

    describe("the list of a release's compose file and scripts", () => {
      const LIST = "tugra-host-files v1\nversion 0.2.0\n";
      const list = (o: Opts = {}, text = LIST, version = VERSION) => {
        writeFileSync(file("HOSTFILES"), text);
        writeFileSync(file("h.json"), bundle({ image: `tugra-host-files/${VERSION}`, digest: sha256(LIST), ...o }));
        return bash(`${roots} pv_check_host_files "$1" "$2" "$3" && echo proven || echo "refused: $PV_ERROR"`, [file("HOSTFILES"), file("h.json"), version]);
      };
      const no = "refused: the build attestation of the release's compose file and scripts is not good: ";
      it("made by the release workflow for this version is proven", () => {
        expect(list()).toBe("proven");
        expect(list({ leaf: "main" })).toBe("proven");
      });
      it("an attestation of another list, of an image or of another version's list proves nothing", () => {
        expect(list({}, `${LIST}x`)).toBe(`${no}it describes other files`);
        expect(list({ image: IMAGE })).toBe(`${no}it describes other files`);
        expect(list({ image: "tugra-host-files/0.1.0", leaf: "main" })).toBe(`${no}it describes other files`);
        expect(list({}, LIST, "0.3.0")).toMatch(/not by Tugra's release workflow for 0\.3\.0/);
        expect(list({ leaf: "fork" })).toMatch(/made by https:\/\/github\.com\/someone/);
      });
      it("a list that is not there, or a version that is none, is refused", () => {
        expect(list({}, LIST, "../x")).toMatch(/^refused: there is no list/);
        expect(bash(`pv_check_host_files "$1" "$2" 0.2.0 && echo proven || echo "refused: $PV_ERROR"`, [file("missing"), file("h.json")])).toMatch(/^refused: there is no list/);
      });
    });

    describe("read from the registry (a curl that serves a folder)", () => {
      const TYPE = "application/vnd.dev.sigstore.bundle.v0.3+json";
      let site: string;
      let bin: string;
      beforeEach(() => {
        site = mkdtempSync(join(dir, "site-"));
        bin = join(site, ".bin");
        mkdirSync(bin);
        writeFileSync(
          join(bin, "curl"),
          `#!/bin/bash
out=""; prev=""; auth=0
for a in "$@"; do [ "$prev" = "--output" ] && out="$a"; [ "$a" = "Authorization: Bearer t0k" ] && auth=1; prev="$a"; url="$a"; done
echo "$url" >> "${site}/.calls"
case "$url" in
  "https://ghcr.io/token?service=ghcr.io&scope=repository:simeraycom/tugra-"*) printf '{"token":"t0k"}' > "$out"; printf 200; exit 0 ;;
  https://ghcr.io/v2/*) ;;
  *) exit 6 ;;
esac
[ "$auth" = 1 ] || { printf 401; exit 0; }
[ ! -e "${site}/.down" ] || exit 28
f="${site}/\${url#https://ghcr.io/v2/simeraycom/}"
if [ -f "$f" ]; then cp "$f" "$out"; printf 200; else echo '{"errors":[]}' > "$out"; printf 404; fi
`,
          { mode: 0o755 },
        );
      });
      const put = (path: string, body: string) => {
        mkdirSync(join(site, path, ".."), { recursive: true });
        writeFileSync(join(site, path), body);
      };
      /** Publish `bundles` for an image, listed under the referrers API or the fallback tag. */
      const attach = (name: string, digest: string, bundles: string[], via: "tag" | "referrers" = "tag") => {
        const refs = bundles.map((b) => {
          const layer = `sha256:${sha256(b)}`;
          put(`tugra-${name}/blobs/${layer}`, b);
          const m = JSON.stringify({ schemaVersion: 2, artifactType: TYPE, layers: [{ mediaType: TYPE, digest: layer, size: b.length }] });
          put(`tugra-${name}/manifests/sha256:${sha256(m)}`, m);
          return { digest: `sha256:${sha256(m)}`, artifactType: TYPE, size: m.length };
        });
        const other = { digest: `sha256:${D("f")}`, artifactType: "application/spdx+json", size: 1 };
        put(via === "tag" ? `tugra-${name}/manifests/sha256-${digest}` : `tugra-${name}/referrers/sha256:${digest}`, JSON.stringify({ schemaVersion: 2, manifests: [other, ...refs] }));
      };
      const env = () => ({ PATH: `${bin}:${process.env.PATH}` });
      const image = (name = "hub", digest = D("a")) => bash(`${roots} pv_check_image "$1" "$2" "$3" && echo proven || echo "refused: $PV_ERROR"`, [name, digest, VERSION], env());

      it.each(["tag", "referrers"] as const)("finds the attestation by the %s listing, past other attachments", (via) => {
        attach("hub", D("a"), [bundle()], via);
        expect(image()).toBe("proven");
      });
      it("one good attestation is enough: a re-run release has several", () => {
        attach("hub", D("a"), [bundle({ leaf: "branch" }), bundle()]);
        expect(image()).toBe("proven");
      });
      it("says which image and why: no attestation, a bad one, a registry that does not answer", () => {
        expect(image()).toBe("refused: the hub image has no build attestation");
        attach("hub", D("a"), [bundle({ leaf: "fork" })]);
        expect(image()).toMatch(/^refused: the build attestation of the hub image is not good: it was made by https:\/\/github\.com\/someone/);
        writeFileSync(join(site, ".down"), "");
        expect(image()).toBe("refused: could not download the build attestation of the hub image from ghcr.io");
      });
      it("a digest that is not one never reaches a URL", () => {
        expect(image("hub", "../x")).toBe("refused: the hub image has no digest to check");
        expect(image("hub", "")).toBe("refused: the hub image has no digest to check");
      });

      describe("a whole release", () => {
        const agentIndex = (platforms: string[]) => JSON.stringify({ schemaVersion: 2, manifests: platforms.map((d) => ({ digest: `sha256:${d}`, annotations: { "vnd.docker.reference.digest": `sha256:${D("9")}` } })) });
        const release = (over: { agent?: string; agentBody?: string; skip?: string; arm64?: string } = {}) => {
          const body = over.agentBody ?? agentIndex([D("1"), D("2")]);
          const agent = over.agent ?? sha256(body);
          put(`tugra-agent/manifests/sha256:${agent}`, body);
          const all = { hub: D("a"), web: D("b"), updater: D("c"), agent };
          for (const [name, digest] of Object.entries(all)) if (name !== over.skip) attach(name, digest, [bundle({ image: `ghcr.io/simeraycom/tugra-${name}`, digest })]);
          return bash(
            `${roots} HF_REL_HUB=${all.hub} HF_REL_WEB=${all.web} HF_REL_UPDATER=${all.updater} HF_REL_AGENT=${agent} HF_REL_AGENT_AMD64=${D("1")} HF_REL_AGENT_ARM64=${over.arm64 ?? D("2")}; pv_check_release ${VERSION} && echo proven || echo "refused: $PV_ERROR"`,
            [],
            env(),
          );
        };
        it("all four images and the agent's platforms are proven", () => expect(release()).toBe("proven"));
        it.each(["hub", "web", "updater", "agent"])("a release whose %s image has no attestation is refused", (skip) => expect(release({ skip })).toBe(`refused: the ${skip} image has no build attestation`));
        it("an agent platform image outside the attested index is refused, also one that is only mentioned in it", () => {
          expect(release({ arm64: D("8") })).toBe("refused: the agent image for this release is not part of the attested one");
          expect(release({ arm64: D("9") })).toBe("refused: the agent image for this release is not part of the attested one");
        });
        it("an index the registry swapped under the attested digest is refused", () => expect(release({ agent: D("d") })).toBe("refused: the registry's agent image is not the attested one"));
        it("an image the signed release does not name is not asked for", () => {
          attach("hub", D("a"), [bundle()]);
          attach("web", D("b"), [bundle({ image: "ghcr.io/simeraycom/tugra-web", digest: D("b") })]);
          expect(bash(`${roots} HF_REL_HUB=${D("a")} HF_REL_WEB=${D("b")}; pv_check_release ${VERSION} && echo proven || echo "refused: $PV_ERROR"`, [], env())).toBe("proven");
          expect(readFileSync(join(site, ".calls"), "utf8")).not.toMatch(/tugra-(agent|updater)/);
        });
      });
    });
  });
});
