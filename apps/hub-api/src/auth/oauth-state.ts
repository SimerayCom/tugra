import { createHash, createHmac, timingSafeEqual } from "node:crypto";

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

/**
 * The PKCE code verifier (RFC 7636) of a login, derived from its browser nonce so nothing more has to be stored. The state
 * must not carry it: it travels in the same URL as the code, so whoever intercepts one has the other. The state's hash of
 * the nonce does not reveal it.
 */
export function pkceVerifier(nonce: string): string {
  return createHmac("sha256", nonce).update("oidc-pkce-verifier").digest("base64url");
}

/** The S256 code challenge sent on the authorize request for a verifier. */
export function pkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

/** Origin of a URL, or "" when it is not a parseable URL. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/**
 * Where a provider sends the browser back: `path` on the hub when hub and web share one public origin (the `--domain`
 * proxy routes it there), otherwise the web origin's `/api<path>` proxy. Either way the whole login (state cookie,
 * session cookies, redirect) stays on the one origin the browser uses for the panel.
 */
export function callbackUri(path: string, hubPublicUrl: string | undefined, webPublicUrl: string | undefined): string {
  const hub = (hubPublicUrl ?? "http://localhost:3000").replace(/\/$/, "");
  const webOrigin = originOf((webPublicUrl ?? "http://localhost:3001").replace(/\/$/, ""));
  return !webOrigin || originOf(hub) === webOrigin ? `${hub}${path}` : `${webOrigin}/api${path}`;
}

/** The redirect URI the owner registers at the OIDC provider; the authorize and token requests must send exactly this. */
export function oidcRedirectUri(hubPublicUrl: string | undefined, webPublicUrl: string | undefined): string {
  return callbackUri("/auth/oidc/callback", hubPublicUrl, webPublicUrl);
}
