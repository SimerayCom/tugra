import { createHash, timingSafeEqual } from "node:crypto";

/** What the signed state carries for a browser nonce (a hash, so the cookie value never reaches the provider). */
export function bindNonce(nonce: string): string {
  return createHash("sha256").update(nonce).digest("base64url");
}

/** Whether a state's binding belongs to the browser whose state cookie holds `nonce` (constant-time). */
export function isBoundTo(bnd: string | undefined, nonce: string | undefined): boolean {
  if (!nonce || !bnd) return false;
  const want = Buffer.from(bnd);
  const got = Buffer.from(bindNonce(nonce));
  return want.length === got.length && timingSafeEqual(want, got);
}
