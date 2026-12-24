import { isHostedHub } from "../common/public-ip";
import { assertSafeUrl, safeRequest, SsrfError } from "../notifications/safe-url";

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 2 * 1024 * 1024; // Vault itself refuses a secret over 1 MiB

// A secret store commonly lives on an internal/private network, so RFC1918 targets are allowed; loopback,
// link-local and cloud-metadata (169.254.169.254) are always blocked by assertSafeUrl. Re-resolved on every
// call so a DNS record that flips to an internal address is caught (a narrow TOCTOU remains vs fetch's own
// resolve; a hosted hub dials the checked address).
const SSRF_OPTS = { allowPrivate: true } as const;

/** A secret store's failure. `status` 0 = network/timeout (the request never completed). The credential is NEVER
 *  interpolated into the message — a leaked exception must not reveal it. */
export class SecretStoreError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "SecretStoreError";
  }
}

export interface StoreRequest {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
}

/** One JSON request to a secret store: address checked first, a timeout, no redirects, and no credential in any error text. */
export async function storeRequest(store: string, base: string, url: string, req: StoreRequest): Promise<{ status: number; body: unknown }> {
  const unreachable = () => new SecretStoreError(`could not reach the ${store} store at ${base}`, 0);
  // SSRF guard: resolve + classify the target host (loopback/link-local/metadata blocked, private allowed)
  // BEFORE sending the credentialed request, so an operator with `integrations` cannot point the store at
  // an internal/metadata endpoint and use it as a blind scanner.
  try {
    await assertSafeUrl(url, SSRF_OPTS);
  } catch (e) {
    if (e instanceof SsrfError) throw new SecretStoreError("the store address is not allowed (loopback/link-local/metadata are blocked)", 0);
    throw unreachable();
  }
  const headers = { ...req.headers, Accept: "application/json" };
  if (isHostedHub()) {
    // Dial the address that was checked, so the name cannot point somewhere else a moment later.
    try {
      const sized = req.body === undefined ? headers : { ...headers, "Content-Length": String(Buffer.byteLength(req.body)) };
      const res = await safeRequest(url, req.body ?? "", sized, { ...SSRF_OPTS, method: req.method, maxBytes: MAX_BYTES, signal: AbortSignal.timeout(TIMEOUT_MS) });
      let body: unknown;
      try {
        body = JSON.parse(res.body);
      } catch {
        body = undefined;
      }
      return { status: res.status, body };
    } catch {
      throw unreachable();
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: req.method,
      headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      signal: controller.signal,
      // Never follow redirects: undici keeps a custom header (X-Vault-Token) across a cross-origin redirect,
      // so a 3xx to an attacker/internal host would leak the token. A 3xx is treated as a failure status.
      redirect: "manual",
    });
    let body: unknown = undefined;
    try {
      body = await res.json();
    } catch {
      body = undefined; // non-JSON (e.g. a 404 html) — status still drives the decision
    }
    return { status: res.status, body };
  } catch {
    // Network error / timeout / abort — never surface the underlying error (it can embed the URL + headers).
    throw unreachable();
  } finally {
    clearTimeout(timer);
  }
}
