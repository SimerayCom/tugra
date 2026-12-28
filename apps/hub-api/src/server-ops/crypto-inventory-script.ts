import { wrapHostExec } from "./patch-script";

/**
 * The algorithms a server uses, for the "Algorithm inventory" card. A HOST script without arguments. READ-ONLY (it may create the empty
 * /run/sshd, as the key exchange read does). No key material leaves the server, or is even looked at: of sshd's host keys only the public
 * halves are read, and of the proxy's ACME store only the `certificate` values, of which only the key's type and size are printed.
 *
 * Markers:
 *   TUGRA_CI_SSHD=1|0
 *   TUGRA_CI_ALG <kexalgorithms|hostkeyalgorithms|ciphers|macs> <a,b>
 *   TUGRA_CI_HOSTKEY <RSA|ECDSA|ED25519> <bits>
 *   TUGRA_CI_ACME=read|unreadable                one per store that is there
 *   TUGRA_CI_CERT <count> <key algorithm> <bits>  (0: the algorithm has one size only)
 *   TUGRA_CI_END                                 last
 */

/** The ACME stores of Tugra's own proxies (classic and Swarm), each with the one of its DNS-01 resolver. */
export const ACME_STORES = [
  "/etc/tugra/letsencrypt/acme.json",
  "/etc/tugra/letsencrypt/acme-dns.json",
  "/etc/tugra/letsencrypt-swarm/acme.json",
  "/etc/tugra/letsencrypt-swarm/acme-dns.json",
] as const;
/** The `certificate` values of the store `$f`, one per line, however its JSON is laid out. A `key` field never matches. */
export const ACME_CERT_VALUES = `grep -o '"certificate"[[:space:]]*:[[:space:]]*"[A-Za-z0-9+/=]*"' "$f" | cut -d'"' -f4`;
const MAX_CERTS = 500;

export function buildCryptoInventoryScript(): string {
  return [
    "export LC_ALL=C",
    "command -v sshd >/dev/null 2>&1 && [ ! -d /run/sshd ] && mkdir -m 0755 /run/sshd 2>/dev/null",
    "if command -v sshd >/dev/null 2>&1; then echo TUGRA_CI_SSHD=1; else echo TUGRA_CI_SSHD=0; fi",
    "T=$(sshd -T 2>/dev/null)",
    'for k in kexalgorithms hostkeyalgorithms ciphers macs; do printf \'%s\\n\' "$T" | awk -v k="$k" \'$1==k{print "TUGRA_CI_ALG " k " " $2; exit}\'; done',
    // `ssh-keygen -l` of the public half: "<bits> <fingerprint> <comment> (<type>)"; only the type and the size are printed
    'printf \'%s\\n\' "$T" | awk \'$1=="hostkey"{print $2}\' | head -n 8 | while IFS= read -r f; do [ -f "$f.pub" ] && ssh-keygen -l -f "$f.pub" 2>/dev/null | ' +
      'awk \'{t=$NF; gsub(/[()]/,"",t); print "TUGRA_CI_HOSTKEY " t " " $1}\'; done',
    "certs=",
    `for f in ${ACME_STORES.join(" ")}; do`,
    '[ -e "$f" ] || continue',
    'if [ ! -r "$f" ] || ! command -v openssl >/dev/null 2>&1; then echo TUGRA_CI_ACME=unreadable; continue; fi',
    "echo TUGRA_CI_ACME=read",
    // only the value of a "certificate" field is taken: a private key is never matched
    `found=$(${ACME_CERT_VALUES} | head -n ${MAX_CERTS} | while IFS= read -r b; do ` +
      "printf '%s' \"$b\" | base64 -d 2>/dev/null | openssl x509 -noout -text 2>/dev/null | " +
      'awk \'/Public Key Algorithm:/{a=$NF} /Public-Key: \\(/{s=$0; sub(/.*\\(/,"",s); sub(/ bit.*/,"",s); n=s} END{if(a!="") print a " " (n==""?0:n)}\'; done)',
    'certs="$certs$found',
    '"',
    "done",
    'printf \'%s\' "$certs" | awk \'NF==2{c[$1 " " $2]++} END{for (k in c) print "TUGRA_CI_CERT " c[k] " " k}\'',
    "echo TUGRA_CI_END",
  ].join("\n");
}

export const buildCryptoInventoryCommand = (): string => wrapHostExec(buildCryptoInventoryScript(), { deadlineSec: 55, killSec: 5 });

export const SSH_ALGORITHM_KINDS = ["kexalgorithms", "hostkeyalgorithms", "ciphers", "macs"] as const;
export type SshAlgorithmKind = (typeof SSH_ALGORITHM_KINDS)[number];

export interface CryptoInventoryRead {
  sshd: boolean;
  algorithms: Partial<Record<SshAlgorithmKind, string[]>>;
  hostKeys: Array<{ type: string; bits: number }>;
  /** `none`: no ACME store on this server. */
  acme: "read" | "none" | "unreadable";
  certificates: Array<{ count: number; algorithm: string; bits: number | null }>;
}

const ALG_NAME = /^[A-Za-z0-9][A-Za-z0-9@._+-]{1,99}$/;

/** null when the script did not run to its end. */
export function parseCryptoInventory(output: string): CryptoInventoryRead | null {
  const lines = output.split("\n").map((l) => l.replace(/\r$/, ""));
  if (!lines.includes("TUGRA_CI_END")) return null;
  const algorithms: CryptoInventoryRead["algorithms"] = {};
  for (const kind of SSH_ALGORITHM_KINDS) {
    const prefix = `TUGRA_CI_ALG ${kind} `;
    const names = lines.find((l) => l.startsWith(prefix))?.slice(prefix.length).split(",").filter((x) => ALG_NAME.test(x));
    if (names?.length) algorithms[kind] = names;
  }
  const hostKeys = lines.flatMap((l) => {
    const m = /^TUGRA_CI_HOSTKEY ([A-Za-z0-9-]{1,32}) (\d{1,6})$/.exec(l);
    return m ? [{ type: m[1], bits: Number(m[2]) }] : [];
  });
  const certificates = lines
    .flatMap((l) => {
      const m = /^TUGRA_CI_CERT (\d{1,6}) ([A-Za-z0-9._-]{1,40}) (\d{1,6})$/.exec(l);
      return m ? [{ count: Number(m[1]), algorithm: m[2], bits: Number(m[3]) || null }] : [];
    })
    .sort((a, b) => a.algorithm.localeCompare(b.algorithm) || (a.bits ?? 0) - (b.bits ?? 0));
  return {
    sshd: lines.includes("TUGRA_CI_SSHD=1"),
    algorithms,
    hostKeys,
    acme: lines.includes("TUGRA_CI_ACME=unreadable") ? "unreadable" : lines.includes("TUGRA_CI_ACME=read") ? "read" : "none",
    certificates,
  };
}

export const CRYPTO_STATUSES = ["pq_hybrid", "classical", "unknown"] as const;
export type CryptoStatus = (typeof CRYPTO_STATUSES)[number];

const HYBRID_KEX = /^(mlkem\d+(x25519|nistp\d+)-sha\d+|sntrup761x25519-sha512)(@openssh\.com)?$/;
const CLASSICAL = {
  kexalgorithms: /^(curve25519-|curve448-|ecdh-sha2-|diffie-hellman-)/,
  hostkeyalgorithms: /^(sk-)?(ssh-ed25519|ssh-ed448|ssh-rsa|ssh-dss|rsa-sha2-|ecdsa-sha2-|webauthn-sk-ecdsa-)/,
  ciphers: /^(chacha20-poly1305|aes(128|192|256)-(gcm|ctr|cbc)|3des-cbc|rijndael-cbc)/,
  macs: /^(hmac-|umac-)/,
} satisfies Record<SshAlgorithmKind, RegExp>;

/** A name nobody here recognises is `unknown`, never guessed from its look. */
export function sshAlgorithmStatus(kind: SshAlgorithmKind, name: string): CryptoStatus {
  if (kind === "kexalgorithms" && HYBRID_KEX.test(name)) return "pq_hybrid";
  // a post-quantum signature combined with a classical one
  if (kind === "hostkeyalgorithms" && /ml-?dsa/.test(name)) return /ed25519|ecdsa|rsa/.test(name) ? "pq_hybrid" : "unknown";
  return CLASSICAL[kind].test(name) ? "classical" : "unknown";
}

/** Key types of host keys and certificates: the ones that exist today are all classical. */
export const keyStatus = (algorithm: string): CryptoStatus => (/^(rsa(Encryption|ssaPss)?|ecdsa|ed25519|ed448|id-ecPublicKey|dsa(Encryption)?)$/i.test(algorithm) ? "classical" : "unknown");
