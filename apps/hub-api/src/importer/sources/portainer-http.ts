import { GuardedHttpGet, type RawTransport } from "./guarded-get";
import type { PortainerClient } from "./portainer.source";

const hint = (status: number): string =>
  status === 401
    ? " (check the access token: it may be wrong or removed)"
    : status === 403
      ? " (the token's user may not open this: use the token of an administrator)"
      : status === 429
        ? " (rate limited, wait a minute and try again)"
        : "";

/**
 * SSRF-safe client for one Portainer instance, authenticated with a user's access token (`X-API-Key`). A thin wrapper over the shared
 * {@link GuardedHttpGet} core. Read-only: the adapter has no way to send anything but a GET or a HEAD.
 */
export class PortainerHttpClient implements PortainerClient {
  private readonly http: GuardedHttpGet;

  /** `transport` is a test seam; the live client always uses the SSRF-pinned one. */
  constructor(baseUrl: string, token: string, transport?: RawTransport) {
    this.http = new GuardedHttpGet(baseUrl, { apiPrefix: "/api", label: "Portainer", headers: () => ({ "X-API-Key": token }), errorHint: hint, transport });
  }

  get<T>(path: string): Promise<T> {
    return this.http.get<T>(path);
  }

  getBytes(path: string): Promise<Buffer> {
    return this.http.getBytes(path);
  }

  header(path: string, name: string): Promise<string | undefined> {
    return this.http.header(path, name);
  }
}
