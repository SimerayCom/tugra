import { execFileSync } from "node:child_process";
import { ACME_CERT_VALUES, ACME_STORES, buildCryptoInventoryScript, keyStatus, parseCryptoInventory, sshAlgorithmStatus } from "./crypto-inventory-script";

const OUTPUT = [
  "TUGRA_HOST_ENTERED",
  "TUGRA_CI_SSHD=1",
  "TUGRA_CI_ALG kexalgorithms mlkem768x25519-sha256,curve25519-sha256",
  "TUGRA_CI_ALG ciphers chacha20-poly1305@openssh.com,aes256-gcm@openssh.com",
  "TUGRA_CI_HOSTKEY RSA 3072",
  "TUGRA_CI_HOSTKEY ED25519 256",
  "TUGRA_CI_ACME=read",
  "TUGRA_CI_CERT 3 rsaEncryption 4096",
  "TUGRA_CI_CERT 1 ED25519 0",
  "TUGRA_CI_END",
].join("\n");

describe("the algorithm inventory script", () => {
  const script = buildCryptoInventoryScript();

  it("is valid shell", () => {
    expect(() => execFileSync("bash", ["-n"], { input: script })).not.toThrow();
  });

  it("takes only the certificates of the ACME store and reads no private key", () => {
    expect(script).toContain('"certificate"');
    expect(script).not.toMatch(/"key"|PrivateKey|openssl (p?key|rsa|ec)\b/);
    // of sshd's host keys, the public half only
    expect(script).toContain('ssh-keygen -l -f "$f.pub"');
  });

  it("looks in the stores of both resolvers of both proxies", () => {
    for (const dir of ["letsencrypt", "letsencrypt-swarm"]) {
      for (const file of ["acme.json", "acme-dns.json"]) {
        expect(ACME_STORES).toContain(`/etc/tugra/${dir}/${file}`);
        expect(script).toContain(`/etc/tugra/${dir}/${file}`);
      }
    }
  });

  const STORE = {
    le: {
      Account: { PrivateKey: "c2VjcmV0" },
      Certificates: [
        { domain: { main: "a.example.com" }, certificate: "Y2VydC1h", key: "a2V5LWE=", Store: "default" },
        { domain: { main: "b.example.com" }, certificate: "Y2VydC1i+/8=", key: "a2V5LWI=", Store: "default" },
      ],
    },
  };
  it.each([
    ["pretty-printed, as the proxy writes it", JSON.stringify(STORE, null, 2)],
    ["on one line, as the cutover import writes it", JSON.stringify(STORE)],
  ])("gets the certificates and never a key out of a store %s", (_, json) => {
    // `-` makes grep read the store from stdin
    const out = execFileSync("bash", ["-c", `f=-; ${ACME_CERT_VALUES}`], { input: json, encoding: "utf8" });
    expect(out.trim().split("\n")).toEqual(["Y2VydC1h", "Y2VydC1i+/8="]);
  });

  it("parses what the server said", () => {
    expect(parseCryptoInventory(OUTPUT)).toEqual({
      sshd: true,
      algorithms: { kexalgorithms: ["mlkem768x25519-sha256", "curve25519-sha256"], ciphers: ["chacha20-poly1305@openssh.com", "aes256-gcm@openssh.com"] },
      hostKeys: [{ type: "RSA", bits: 3072 }, { type: "ED25519", bits: 256 }],
      acme: "read",
      certificates: [{ count: 1, algorithm: "ED25519", bits: null }, { count: 3, algorithm: "rsaEncryption", bits: 4096 }],
    });
  });

  it("is null for a script that did not reach its end", () => {
    expect(parseCryptoInventory(OUTPUT.replace("TUGRA_CI_END", ""))).toBeNull();
  });

  it("calls a name hybrid or classical only when it knows it", () => {
    expect(sshAlgorithmStatus("kexalgorithms", "sntrup761x25519-sha512@openssh.com")).toBe("pq_hybrid");
    expect(sshAlgorithmStatus("kexalgorithms", "mlkem768nistp256-sha256")).toBe("pq_hybrid");
    expect(sshAlgorithmStatus("kexalgorithms", "diffie-hellman-group14-sha256")).toBe("classical");
    expect(sshAlgorithmStatus("kexalgorithms", "something-new@example.com")).toBe("unknown");
    expect(sshAlgorithmStatus("hostkeyalgorithms", "rsa-sha2-512")).toBe("classical");
    expect(sshAlgorithmStatus("macs", "hmac-sha2-256-etm@openssh.com")).toBe("classical");
    expect(keyStatus("id-ecPublicKey")).toBe("classical");
    expect(keyStatus("ML-DSA-65")).toBe("unknown");
  });
});
