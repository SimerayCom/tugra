import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from "node:crypto";

type Item = number | string | Buffer | [Item, Item][];

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
}
/** Just enough CBOR to write an attestation. Maps are lists of pairs, so a test can also write a broken one. */
export function cbor(v: Item): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.length), ...v.flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export const b64u = (b: Buffer | string): string => Buffer.from(b).toString("base64url");
const sha256 = (b: Buffer | string): Buffer => createHash("sha256").update(b).digest();

export type Kind = "es256" | "ed25519" | "rs256";

/** A passkey as a phone or a security key would hold it: it makes real keys and signs for real. */
export class Authenticator {
  readonly id = randomBytes(32);
  private readonly key: KeyObject;
  readonly cose: Buffer;
  counter = 0;
  /** User present + user verified. */
  flags = 0x05;

  constructor(readonly origin: string, readonly kind: Kind = "es256") {
    const pair =
      kind === "es256" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : kind === "ed25519" ? generateKeyPairSync("ed25519") : generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.key = pair.privateKey;
    const jwk = pair.publicKey.export({ format: "jwk" });
    const part = (s?: string) => Buffer.from(s!, "base64url");
    this.cose = cbor(
      kind === "es256" ? [[1, 2], [3, -7], [-1, 1], [-2, part(jwk.x)], [-3, part(jwk.y)]]
        : kind === "ed25519" ? [[1, 1], [3, -8], [-1, 6], [-2, part(jwk.x)]]
          : [[1, 3], [3, -257], [-1, part(jwk.n)], [-2, part(jwk.e)]],
    );
  }

  private authData(flags: number, host: string, tail = Buffer.alloc(0)): Buffer {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(this.counter);
    return Buffer.concat([sha256(host), Buffer.from([flags]), count, tail]);
  }

  private client(type: string, challenge: string, over: object): string {
    return b64u(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false, ...over }));
  }

  create(challenge: string, over: object = {}, host = new URL(this.origin).hostname) {
    const length = Buffer.from([this.id.length >> 8, this.id.length & 255]);
    const authData = this.authData(this.flags | 0x40, host, Buffer.concat([Buffer.alloc(16), length, this.id, this.cose]));
    return { clientDataJSON: this.client("webauthn.create", challenge, over), attestationObject: b64u(cbor([["fmt", "none"], ["attStmt", []], ["authData", authData]])) };
  }

  get(challenge: string, over: object = {}, host = new URL(this.origin).hostname) {
    const clientDataJSON = this.client("webauthn.get", challenge, over);
    const authData = this.authData(this.flags, host);
    const signature = sign(this.kind === "ed25519" ? null : "sha256", Buffer.concat([authData, sha256(Buffer.from(clientDataJSON, "base64url"))]), this.key);
    return { id: b64u(this.id), clientDataJSON, authenticatorData: b64u(authData), signature: b64u(signature) };
  }
}
