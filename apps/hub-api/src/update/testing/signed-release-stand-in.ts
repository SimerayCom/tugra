import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalizeManifest, derivePublicKeyB64, seedToPrivateKey, signDetached, validateManifest } from "../manifest-merge";

/**
 * Test helper: scripts/update.sh only installs a release its publisher signed, so every rig that runs a real update needs a
 * publisher. This one signs a versions.json (built, validated and serialised by the module the release runner uses) that
 * describes exactly what the queued job names, which is what an honest hub queues.
 */
export const UPDATER_DIGEST = "e".repeat(64);

export interface Publisher {
  priv: KeyObject;
  publicKeyB64: string;
}
export function newPublisher(): Publisher {
  const { privateKey } = generateKeyPairSync("ed25519");
  const priv = seedToPrivateKey(Buffer.from(privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32)).toString("base64"));
  return { priv, publicKeyB64: derivePublicKeyB64(priv) };
}

const HEX64 = /^[0-9a-f]{64}$/;
const hex = (v: string | undefined): string | undefined => (v && HEX64.test(v) ? v : undefined);

/** The channel entry an honest hub would have read before queueing `job`. */
export function entryForJob(job: Record<string, string | undefined>): Record<string, unknown> {
  const hub = hex(job.hubDigest);
  const web = hex(job.webDigest);
  const amd64 = hex(job.agentAmd64Digest);
  const arm64 = hex(job.agentArm64Digest);
  const host = hex(job.hostFilesDigest);
  return {
    version: job.targetVersion ?? "0.2.0",
    imageDigests: { ...(hub ? { hub } : {}), ...(web ? { web } : {}), updater: UPDATER_DIGEST },
    ...(amd64 || arm64 ? { agentSha256: { ...(amd64 ? { amd64 } : {}), ...(arm64 ? { arm64 } : {}) } } : {}),
    ...(host ? { hostFilesDigest: host } : {}),
  };
}

/** Write a signed versions.json (+ .sig) into `dir`. */
export function publishVersions(dir: string, priv: KeyObject, channels: Record<string, Record<string, unknown>>): void {
  const body = canonicalizeManifest(validateManifest({ tugra: channels }));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "versions.json"), body);
  writeFileSync(join(dir, "versions.json.sig"), `${signDetached(priv, body)}\n`);
}

/** Does this machine's openssl verify ed25519? The updater image and CI ship OpenSSL 3; macOS' stock LibreSSL cannot. */
let canVerify: boolean | undefined;
export function opensslVerifiesEd25519(): boolean {
  if (canVerify !== undefined) return canVerify;
  const dir = mkdtempSync(join(tmpdir(), "ed25519-probe-"));
  try {
    const { priv, publicKeyB64 } = newPublisher();
    writeFileSync(join(dir, "m"), "probe\n");
    writeFileSync(join(dir, "m.sig"), signDetached(priv, "probe\n"));
    const lib = join(__dirname, "..", "..", "..", "..", "..", "scripts", "lib", "hostfiles.sh");
    // a wrong path would look like an openssl that cannot verify, and every rig would quietly run without the check
    if (!existsSync(lib)) throw new Error(`${lib} is not there`);
    canVerify = spawnSync("bash", ["-c", `. "${lib}"; hf_verify_sig "$1" "$1.sig" "$2"`, "x", join(dir, "m"), publicKeyB64]).status === 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return canVerify;
}

/**
 * For a rig without a release server of its own: put one in its bin dir (a curl that serves `dir`), publish what `job` names and
 * return the settings that make the updater read it. A machine whose openssl cannot check any signature gets the operator's opt-out
 * instead: those rigs are about other steps of the update, and host-files-script.spec.ts covers the check itself.
 */
export function serveSignedRelease(dir: string, bin: string, job: Record<string, string | undefined> | null): Record<string, string> {
  if (!opensslVerifiesEd25519()) return { TUGRA_RELEASE_CHECK: "0" };
  const pub = newPublisher();
  publishVersions(dir, pub.priv, { beta: entryForJob(job ?? {}) });
  if (!existsSync(join(bin, "curl"))) {
    writeFileSync(
      join(bin, "curl"),
      `#!/bin/sh
out=""; url=""; prev=""
for a in "$@"; do [ "$prev" = "--output" ] && out="$a"; prev="$a"; url="$a"; done
case "$url" in https://releases.test/*) src="${dir}/\${url#https://releases.test/}" ;; *) exit 22 ;; esac
[ -f "$src" ] || exit 22
cp "$src" "$out"
`,
      { mode: 0o755 },
    );
  }
  return { UPDATE_MANIFEST_URL: "https://releases.test/versions.json", UPDATE_PUBLISHER_KEY: pub.publicKeyB64 };
}
