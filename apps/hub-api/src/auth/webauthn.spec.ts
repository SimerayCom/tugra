import { Authenticator, b64u, cbor, type Kind } from "../../test/helpers/authenticator";
import { coseToKey, readCbor, readClientData, readRegistration, rpIdOf, verifyAssertion } from "./webauthn";

const ORIGIN = "https://panel.example.com";
const registered = (a: Authenticator) => ({ ...readRegistration(a.create("c").attestationObject, a.origin), origin: a.origin });

describe("webauthn: a passkey is made and signs in", () => {
  it.each<Kind>(["es256", "ed25519", "rs256"])("%s", (kind) => {
    const a = new Authenticator(ORIGIN, kind);
    const p = registered(a);
    expect(p.credentialId).toBe(b64u(a.id));
    expect(verifyAssertion(a.get("c"), p)).toBe(0);
  });

  it("another authenticator's signature, a changed signature and changed client data are refused", () => {
    const a = new Authenticator(ORIGIN);
    const p = registered(a);
    const good = a.get("c");
    expect(() => verifyAssertion(new Authenticator(ORIGIN).get("c"), p)).toThrow("signature does not match");
    expect(() => verifyAssertion({ ...good, signature: b64u("nonsense") }, p)).toThrow("signature does not match");
    expect(() => verifyAssertion({ ...good, clientDataJSON: a.get("other").clientDataJSON }, p)).toThrow("signature does not match");
    const raised = Buffer.from(good.authenticatorData, "base64url");
    raised[36] = 9; // a counter the authenticator never signed
    expect(() => verifyAssertion({ ...good, authenticatorData: b64u(raised) }, p)).toThrow("signature does not match");
  });

  it("a page on a subdomain or another port cannot use the panel's passkey, although the host in the signature is right", () => {
    const a = new Authenticator(ORIGIN);
    const p = registered(a);
    for (const origin of ["https://app.panel.example.com", "https://panel.example.com:8443", "http://panel.example.com"]) {
      expect(() => verifyAssertion(a.get("c", { origin }), p)).toThrow("signed on another address");
    }
    expect(() => verifyAssertion(a.get("c", {}, "evil.example.org"), p)).toThrow("made for another host");
    expect(() => verifyAssertion(a.get("c", { crossOrigin: true }), p)).toThrow("framed");
  });

  it("a passkey made for another host is not kept", () => {
    const a = new Authenticator(ORIGIN);
    expect(() => readRegistration(a.create("c", {}, "evil.example.org").attestationObject, ORIGIN)).toThrow("made for another host");
  });

  it("the person must have been verified, not only present", () => {
    const a = new Authenticator(ORIGIN);
    const p = registered(a);
    for (const flags of [0x01, 0x04, 0x00]) {
      a.flags = flags;
      expect(() => verifyAssertion(a.get("c"), p)).toThrow("did not verify the person");
      expect(() => readRegistration(a.create("c").attestationObject, ORIGIN)).toThrow("did not verify the person");
    }
  });

  it("the counter must grow once an authenticator uses one", () => {
    const a = new Authenticator(ORIGIN);
    const p = registered(a);
    a.counter = 7;
    expect(verifyAssertion(a.get("c"), p)).toBe(7);
    for (const seen of [7, 8]) expect(() => verifyAssertion(a.get("c"), { ...p, signCount: seen })).toThrow("counter went back");
    a.counter = 0;
    expect(() => verifyAssertion(a.get("c"), { ...p, signCount: 7 })).toThrow("counter went back");
  });

  it("a signature for one ceremony is not accepted for the other", () => {
    const a = new Authenticator(ORIGIN);
    expect(() => readClientData(a.create("c").clientDataJSON, "webauthn.get")).toThrow("malformed client data");
    expect(() => readClientData(a.get("c").clientDataJSON, "webauthn.create")).toThrow("malformed client data");
    for (const bad of [b64u("null"), b64u("[]"), b64u("{"), ""]) expect(() => readClientData(bad, "webauthn.get")).toThrow("malformed client data");
  });
});

describe("webauthn: input that is not what a browser sends", () => {
  it("a cut or padded attestation is refused, never a crash of another kind", () => {
    const whole = Buffer.from(new Authenticator(ORIGIN).create("c").attestationObject, "base64url");
    for (let n = 0; n < whole.length; n++) expect(() => readRegistration(b64u(whole.subarray(0, n)), ORIGIN)).toThrow(/CBOR|malformed|credential|another host/);
  });

  it("CBOR: deep nesting, huge lengths, indefinite lengths, tags and repeated keys", () => {
    expect(() => readCbor(Buffer.alloc(50, 0x81))).toThrow("malformed CBOR");
    expect(() => readCbor(Buffer.from([0x9a, 0xff, 0xff, 0xff, 0xff]))).toThrow("malformed CBOR");
    expect(() => readCbor(Buffer.from([0x5f, 0x41, 0x00, 0xff]))).toThrow("unsupported CBOR length");
    expect(() => readCbor(Buffer.from([0xc0, 0x00]))).toThrow("unsupported CBOR value");
    expect(() => readCbor(cbor([[1, 1], [1, 2]]))).toThrow("malformed CBOR");
    expect(readCbor(cbor([[1, -7], ["a", 300]])).value).toEqual(new Map<unknown, unknown>([[1, -7], ["a", 300]]));
  });

  it("keys: only what was offered, whole, and on the curve", () => {
    const key = (pairs: Parameters<typeof cbor>[0]) => () => coseToKey(readCbor(cbor(pairs)).value);
    const n32 = Buffer.alloc(32, 1);
    expect(key([[1, 2], [3, -7], [-1, 1], [-2, n32], [-3, n32]])).toThrow("malformed public key"); // not a point of P-256
    expect(key([[1, 2], [3, -7], [-1, 1], [-2, n32]])).toThrow("malformed public key");
    expect(key([[1, 3], [3, -257], [-1, Buffer.alloc(64, 1)], [-2, Buffer.from([1, 0, 1])]])).toThrow("malformed public key"); // 512-bit RSA
    expect(key([[1, 2], [3, -47], [-1, 8], [-2, n32], [-3, n32]])).toThrow("unsupported key algorithm");
    expect(key("x")).toThrow("malformed public key");
  });

  it.each([
    ["https://panel.example.com", "panel.example.com"],
    ["https://panel.example.com:8443", "panel.example.com"],
    ["http://localhost:3001", "localhost"],
    ["http://panel.example.com", null],
    ["https://203.0.113.7", null],
    ["https://[2001:db8::1]", null],
    ["nonsense", null],
  ])("rpIdOf(%s) = %s", (origin, id) => expect(rpIdOf(origin)).toBe(id));
});
