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
