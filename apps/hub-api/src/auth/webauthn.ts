import { createHash, createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";

/**
 * The server half of WebAuthn (W3C Web Authentication Level 2) as passkeys need it: read what a browser returns when a passkey is made (§7.1) and
 * check the signature it returns at sign-in (§7.2). Attestation is not asked for and not judged ("none"): any authenticator is welcome. Every
 * failure throws WebAuthnError; its message is for the hub's own use, the visitor only learns that the passkey was not accepted.
 */
export class WebAuthnError extends Error {}

/** COSE algorithms offered to the browser, in order of preference: EdDSA, ES256, RS256 (Windows Hello). */
export const PASSKEY_ALGS = [-8, -7, -257] as const;

const MAX_CREDENTIAL_ID = 1023;
const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_CREDENTIAL = 0x40;

const fail = (why: string): never => {
  throw new WebAuthnError(why);
};

// ── CBOR (RFC 8949), only what authenticators send: definite lengths, no floats, no tags ──

type Cbor = number | string | boolean | null | undefined | Buffer | Cbor[] | Map<Cbor, Cbor>;

/** Read one CBOR item at `at`; returns it with the offset behind it. */
export function readCbor(b: Buffer, at = 0, depth = 0): { value: Cbor; end: number } {
  if (depth > 6 || at >= b.length) fail("malformed CBOR");
  const major = b[at] >> 5;
  const info = b[at] & 0x1f;
  let pos = at + 1;
  if (major === 7) {
    const simple: Record<number, Cbor> = { 20: false, 21: true, 22: null, 23: undefined };
    if (!(info in simple)) fail("unsupported CBOR value");
    return { value: simple[info], end: pos };
  }
  let n = info;
  if (info >= 24) {
    const size = info <= 26 ? 1 << (info - 24) : fail("unsupported CBOR length");
    if (pos + size > b.length) fail("malformed CBOR");
    n = b.readUIntBE(pos, size);
    pos += size;
  }
  switch (major) {
    case 0:
      return { value: n, end: pos };
    case 1:
      return { value: -1 - n, end: pos };
    case 2:
    case 3: {
      if (pos + n > b.length) fail("malformed CBOR");
      const part = b.subarray(pos, pos + n);
      return { value: major === 2 ? part : part.toString("utf8"), end: pos + n };
    }
    case 4: {
      const list: Cbor[] = [];
      for (let i = 0; i < n; i++) {
        const item = readCbor(b, pos, depth + 1);
        list.push(item.value);
        pos = item.end;
      }
      return { value: list, end: pos };
    }
    case 5: {
      const map = new Map<Cbor, Cbor>();
      for (let i = 0; i < n; i++) {
        const key = readCbor(b, pos, depth + 1);
        const item = readCbor(b, key.end, depth + 1);
        if (map.has(key.value)) fail("malformed CBOR");
        map.set(key.value, item.value);
        pos = item.end;
      }
      return { value: map, end: pos };
    }
    default:
      return fail("unsupported CBOR value");
  }
}

// ── keys ──

/** A COSE public key (RFC 9053) as a Node key; only the algorithms that were offered. */
export function coseToKey(cose: Cbor): KeyObject {
  if (!(cose instanceof Map)) return fail("malformed public key");
  const bytes = (label: number, min: number, max = min): string => {
    const v = cose.get(label);
    return Buffer.isBuffer(v) && v.length >= min && v.length <= max ? v.toString("base64url") : fail("malformed public key");
  };
  const is = (kty: number, alg: number, crv?: number) => cose.get(1) === kty && cose.get(3) === alg && (crv === undefined || cose.get(-1) === crv);
  let jwk: JsonWebKey;
  if (is(2, -7, 1)) jwk = { kty: "EC", crv: "P-256", x: bytes(-2, 32), y: bytes(-3, 32) };
  else if (is(1, -8, 6)) jwk = { kty: "OKP", crv: "Ed25519", x: bytes(-2, 32) };
  else if (is(3, -257)) jwk = { kty: "RSA", n: bytes(-1, 256, 1024), e: bytes(-2, 1, 8) };
  else return fail("unsupported key algorithm");
  try {
    return createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return fail("malformed public key");
  }
}

// ── what the browser signed ──

const fromB64 = (s: string): Buffer => Buffer.from(s, "base64url");
const sha256 = (b: Buffer | string): Buffer => createHash("sha256").update(b).digest();

interface ClientData {
  challenge: string;
  origin: string;
}

/** The browser's own record of the ceremony: which kind it was, for which challenge, and on which page. */
export function readClientData(clientDataJSON: string, type: "webauthn.create" | "webauthn.get"): ClientData {
  let d: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown } | null;
  try {
    d = JSON.parse(fromB64(clientDataJSON).toString("utf8"));
  } catch {
    return fail("malformed client data");
  }
  if (!d || typeof d !== "object" || d.type !== type || typeof d.challenge !== "string" || !d.challenge || typeof d.origin !== "string") return fail("malformed client data");
  if (d.crossOrigin === true) return fail("the page was framed by another site");
  return { challenge: d.challenge, origin: d.origin };
}

/** The relying party id of a panel address: its host name. Null where browsers offer no passkeys: an IP address, or plain http (but localhost). */
export function rpIdOf(origin: string): string | null {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    return null;
  }
  const host = u.hostname;
  if (host === "localhost") return host;
  if (u.protocol !== "https:" || host.startsWith("[") || /^\d+(\.\d+){3}$/.test(host)) return null;
  return host || null;
}

interface AuthData {
  signCount: number;
  credential: Buffer | null;
}

/** Authenticator data (§6.1): made for this host, with the person present and verified (a PIN, a fingerprint, a face). */
function readAuthData(b: Buffer, rpId: string): AuthData {
  if (b.length < 37) return fail("malformed authenticator data");
  if (!b.subarray(0, 32).equals(sha256(rpId))) return fail("made for another host");
  const flags = b[32];
  if (!(flags & FLAG_USER_PRESENT) || !(flags & FLAG_USER_VERIFIED)) return fail("the authenticator did not verify the person");
  return { signCount: b.readUInt32BE(33), credential: flags & FLAG_CREDENTIAL ? b.subarray(37) : null };
}

export interface NewPasskey {
  credentialId: string;
  /** SPKI, DER, base64. */
  publicKey: string;
  signCount: number;
}

/** The passkey a browser just made for `origin`. The caller has already matched the challenge and the origin. */
export function readRegistration(attestationObject: string, origin: string): NewPasskey {
  const rpId = rpIdOf(origin) ?? fail("no passkeys on this address");
  const att = readCbor(fromB64(attestationObject)).value;
  const raw = att instanceof Map ? att.get("authData") : null;
  if (!Buffer.isBuffer(raw)) return fail("malformed attestation");
  const { signCount, credential } = readAuthData(raw, rpId);
  // aaguid (16), length (2), id, COSE key
  if (!credential || credential.length < 18) return fail("no credential in the attestation");
  const len = credential.readUInt16BE(16);
  if (len === 0 || len > MAX_CREDENTIAL_ID || credential.length < 18 + len) return fail("malformed credential id");
  const key = coseToKey(readCbor(credential, 18 + len).value);
  return { credentialId: credential.subarray(18, 18 + len).toString("base64url"), publicKey: key.export({ type: "spki", format: "der" }).toString("base64"), signCount };
}

export interface Assertion {
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}

/** Check a sign-in signature against the stored passkey; returns the authenticator's new counter. */
export function verifyAssertion(a: Assertion, passkey: { publicKey: string; origin: string; signCount: number }): number {
  // The exact origin, not only the host: a page on a subdomain may ask the browser for this host's passkeys too.
  if (readClientData(a.clientDataJSON, "webauthn.get").origin !== passkey.origin) return fail("signed on another address");
  const authData = fromB64(a.authenticatorData);
  const { signCount } = readAuthData(authData, rpIdOf(passkey.origin) ?? fail("no passkeys on this address"));
  const key = createPublicKey({ key: Buffer.from(passkey.publicKey, "base64"), format: "der", type: "spki" });
  const signed = Buffer.concat([authData, sha256(fromB64(a.clientDataJSON))]);
  let ok = false;
  try {
    ok = verify(key.asymmetricKeyType === "ed25519" ? null : "sha256", signed, key, fromB64(a.signature));
  } catch {
    ok = false; // a signature that is not even one
  }
  if (!ok) return fail("the signature does not match");
  // A counter that does not grow means a copied authenticator (§6.1.1). Synced passkeys always send 0.
  if ((signCount !== 0 || passkey.signCount !== 0) && signCount <= passkey.signCount) return fail("the authenticator's counter went back");
  return signCount;
}

/** Where the challenge of a passkey being added is kept (Redis). */
export const passkeyAddKey = (userId: string): string => `passkey:add:${userId}`;
