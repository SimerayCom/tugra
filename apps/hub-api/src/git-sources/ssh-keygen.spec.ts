import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { carriedSshKey, generateEd25519DeployKey } from "./ssh-keygen";

function sshKeygenAvailable(): boolean {
  try {
    execFileSync("ssh-keygen", ["-h"], { stdio: "ignore" });
    return true;
  } catch (e) {
    // -h exits non-zero but exists; treat "command not found" (ENOENT) as unavailable.
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

describe("generateEd25519DeployKey", () => {
  it("produces an OpenSSH public-key line and a BEGIN OPENSSH PRIVATE KEY block", () => {
    const k = generateEd25519DeployKey();
    expect(k.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* tugra$/);
    expect(k.privateKeyOpenSsh.startsWith("-----BEGIN OPENSSH PRIVATE KEY-----\n")).toBe(true);
    expect(k.privateKeyOpenSsh.endsWith("-----END OPENSSH PRIVATE KEY-----\n")).toBe(true);
    expect(k.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
  });

  it("two calls yield distinct keys", () => {
    expect(generateEd25519DeployKey().publicKey).not.toBe(generateEd25519DeployKey().publicKey);
  });

  // The real proof: OpenSSH must accept our hand-serialized private key and derive the SAME public key.
  (sshKeygenAvailable() ? it : it.skip)("OpenSSH parses the private key and derives the matching public key", () => {
    const k = generateEd25519DeployKey();
    const dir = mkdtempSync(join(tmpdir(), "tugra-ssh-"));
    try {
      const keyFile = join(dir, "id_ed25519");
      writeFileSync(keyFile, k.privateKeyOpenSsh, { mode: 0o600 });
      const derived = execFileSync("ssh-keygen", ["-y", "-f", keyFile]).toString().trim();
      // ssh-keygen -y prints "ssh-ed25519 <b64>" (no comment) — compare the key material.
      expect(derived.split(" ").slice(0, 2).join(" ")).toBe(k.publicKey.split(" ").slice(0, 2).join(" "));
      const fp = execFileSync("ssh-keygen", ["-lf", keyFile]).toString();
      expect(fp).toContain(k.fingerprint);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("carriedSshKey: a deploy key another platform made is kept as it is", () => {
  it("an openssh-key-v1 key gives back the same public line (the repository already trusts it)", () => {
    const k = generateEd25519DeployKey();
    const c = carriedSshKey(k.privateKeyOpenSsh);
    expect(c?.publicKey).toBe(k.publicKey.split(" ").slice(0, 2).join(" "));
    expect(c?.fingerprint).toBe(k.fingerprint);
    expect(c?.privateKeyOpenSsh).toBe(k.privateKeyOpenSsh);
  });

  it("an RSA key in PEM gives its ssh-rsa line; OpenSSH derives the same one", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const c = carriedSshKey(pem);
    expect(c?.publicKey).toMatch(/^ssh-rsa AAAAB3NzaC1yc2E[A-Za-z0-9+/=]+$/);
    if (!sshKeygenAvailable()) return;
    const dir = mkdtempSync(join(tmpdir(), "tugra-ssh-"));
    try {
      const keyFile = join(dir, "id_rsa");
      writeFileSync(keyFile, c!.privateKeyOpenSsh, { mode: 0o600 });
      expect(execFileSync("ssh-keygen", ["-y", "-f", keyFile]).toString().trim().split(" ").slice(0, 2).join(" ")).toBe(c!.publicKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a key with a passphrase, another PEM shape or junk is not kept (a new key is made instead)", () => {
    const k = generateEd25519DeployKey();
    const body = Buffer.from(k.privateKeyOpenSsh.split("\n").slice(1, -2).join(""), "base64");
    // same container, cipher "aes256-ctr": the key cannot be used without its passphrase
    const enc = Buffer.concat([body.subarray(0, 15), Buffer.from([0, 0, 0, 10]), Buffer.from("aes256-ctr"), body.subarray(15 + 8)]);
    expect(carriedSshKey(`-----BEGIN OPENSSH PRIVATE KEY-----\n${enc.toString("base64")}\n-----END OPENSSH PRIVATE KEY-----\n`)).toBeNull();
    const { privateKey } = generateKeyPairSync("ed25519");
    expect(carriedSshKey(privateKey.export({ type: "pkcs8", format: "pem" }).toString())).toBeNull();
    expect(carriedSshKey("not a key")).toBeNull();
    expect(carriedSshKey("-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----")).toBeNull();
  });
});
