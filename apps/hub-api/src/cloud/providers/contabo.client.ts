import { Injectable } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import type { CloudAccount, CloudOobProvider, OobPowerAction, ProviderActionResult, ProviderServerState } from "./cloud-provider.interface";

const CONTABO_API_BASE = "https://api.contabo.com/v1"; // fixed hosts, never user-supplied
const CONTABO_TOKEN_URL = "https://auth.contabo.com/auth/realms/contabo/protocol/openid-connect/token";
const CONTABO_TIMEOUT_MS = 20_000;
const LIST_PER_PAGE = 100;
const LIST_MAX_PAGES = 10;
/** An access token is dropped this long before it runs out. */
const TOKEN_MARGIN_MS = 30_000;
const TOKEN_CACHE_MAX = 100;

const POWER_ENDPOINT: Record<OobPowerAction, string> = { power_on: "start", power_off: "stop", reboot: "restart", shutdown: "shutdown" };

/** A Contabo API failure. `status` 0 = network or timeout (`timedOut`). */
export class ContaboApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly timedOut = false,
  ) {
    super(message);
    this.name = "ContaboApiError";
  }
}

/** What Contabo's control panel shows under "API": four values that are traded for a short-lived access token. */
export interface ContaboLogin {
  clientId: string;
  clientSecret: string;
  apiUser: string;
  apiPassword: string;
}

interface ContaboInstance {
  instanceId?: number | string;
  name?: string;
  displayName?: string;
  status?: string;
  ipConfig?: { v4?: { ip?: string } | null; v6?: { ip?: string } | null } | null;
}

/**
 * Contabo API client: the servers of an account and their power. Ordering a server is left out on purpose (it starts a paid contract of at
 * least a month), so is cancelling one. The credential is the JSON of a ContaboLogin, passed to every method and never kept: only the access
 * token it was traded for is, under the credential's hash, until it runs out. Nothing of either is put into a thrown message.
 */
@Injectable()
export class ContaboApiClient implements CloudAccount, CloudOobProvider {
  readonly name = "contabo";
  readonly features = { rescue: false, console: false };
  private readonly tokens = new Map<string, { token: Promise<string>; until: number }>();

  /** Signs in and reads one server: both the login and its access to the compute API must hold. */
  async verifyToken(credential: string): Promise<{ valid: boolean }> {
    try {
      this.tokens.delete(keyOf(credential)); // a test asks Contabo, not the cache
      await this.request("GET", "/compute/instances?page=1&size=1", credential);
      return { valid: true };
    } catch (e) {
      if (e instanceof ContaboApiError && (e.status === 401 || e.status === 403)) return { valid: false };
      throw e;
    }
  }

  async getServerState(credential: string, providerServerId: string): Promise<ProviderServerState> {
    const res = await this.request<{ data?: ContaboInstance[] }>("GET", `/compute/instances/${pathId(providerServerId)}`, credential);
    const found = res?.data?.[0];
    if (!found?.instanceId) throw new ContaboApiError("contabo did not return the server", 502);
    return toState(found);
  }

  async listServers(credential: string): Promise<ProviderServerState[]> {
    const out: ProviderServerState[] = [];
    for (let page = 1; page <= LIST_MAX_PAGES; page++) {
      const res = await this.request<{ data?: ContaboInstance[]; _pagination?: { totalPages?: number } }>("GET", `/compute/instances?page=${page}&size=${LIST_PER_PAGE}`, credential);
      for (const i of res?.data ?? []) if (i?.instanceId) out.push(toState(i));
      if (page >= (res?._pagination?.totalPages ?? 1)) break;
    }
    return out;
  }

  /** start | stop (cuts power) | restart (hard) | shutdown (graceful). Contabo confirms the order, not that it was carried out. */
  async power(credential: string, providerServerId: string, action: OobPowerAction): Promise<ProviderActionResult> {
    const command = POWER_ENDPOINT[action];
    await this.request("POST", `/compute/instances/${pathId(providerServerId)}/actions/${command}`, credential);
    return { id: "", status: "running", command };
  }

  private async request<T = unknown>(method: string, path: string, credential: string): Promise<T> {
    const key = keyOf(credential);
    for (let attempt = 1; ; attempt++) {
      const token = await this.accessToken(credential, key);
      const res = await send(`${CONTABO_API_BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-request-id": randomUUID() },
      });
      if (res.ok) return res.json as T;
      if (res.status === 401) {
        // The token ran out early or was revoked. Nothing was carried out, so asking once more with a new one is safe.
        this.tokens.delete(key);
        if (attempt === 1) continue;
      }
      const said = (res.json as { message?: unknown } | null)?.message;
      const text = typeof said === "string" ? said : Array.isArray(said) ? said.filter((m) => typeof m === "string").join("; ") : "";
      throw new ContaboApiError(text ? `contabo: ${redact(text, credential, token).slice(0, 300)}` : `contabo api error (HTTP ${res.status})`, res.status);
    }
  }

  /** The access token of a credential; requests that come together share one sign-in. */
  private accessToken(credential: string, key: string): Promise<string> {
    const now = Date.now();
    const kept = this.tokens.get(key);
    if (kept && kept.until > now) return kept.token;
    for (const [k, v] of this.tokens) if (v.until <= now || this.tokens.size >= TOKEN_CACHE_MAX) this.tokens.delete(k);
    const entry = { token: Promise.resolve(""), until: now + CONTABO_TIMEOUT_MS };
    entry.token = signIn(credential).then(
      (r) => {
        entry.until = Date.now() + r.seconds * 1000 - TOKEN_MARGIN_MS;
        return r.token;
      },
      (e) => {
        if (this.tokens.get(key) === entry) this.tokens.delete(key);
        throw e;
      },
    );
    this.tokens.set(key, entry);
    return entry.token;
  }
}

async function signIn(credential: string): Promise<{ token: string; seconds: number }> {
  const login = parseLogin(credential);
  if (!login) throw new ContaboApiError("the stored contabo login is not complete", 401);
  const res = await send(CONTABO_TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: login.clientId, client_secret: login.clientSecret, username: login.apiUser, password: login.apiPassword, grant_type: "password" }).toString(),
  }).catch((e: ContaboApiError) => {
    // Not a timeout of the call itself: whatever was asked for has not been sent yet.
    throw new ContaboApiError(e.message, e.status);
  });
  // A wrong client, user or password answers 400 or 401 with an OAuth error; its text is not repeated.
  if (res.status === 400 || res.status === 401) throw new ContaboApiError("contabo rejected the login", 401);
  if (!res.ok) throw new ContaboApiError(`contabo sign-in failed (HTTP ${res.status})`, res.status);
  const body = res.json as { access_token?: unknown; expires_in?: unknown } | null;
  if (typeof body?.access_token !== "string" || !body.access_token) throw new ContaboApiError("contabo did not return an access token", 502);
  return { token: body.access_token, seconds: typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 60 };
}

async function send(url: string, init: { method: string; headers: Record<string, string>; body?: string }): Promise<{ ok: boolean; status: number; json: unknown }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONTABO_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal, redirect: "error" });
    const json = await res.json().catch(() => null);
    if (ctrl.signal.aborted) throw new Error("aborted");
    return { ok: res.ok, status: res.status, json };
  } catch {
    // Network or timeout: never surface what lived in the request.
    if (ctrl.signal.aborted) throw new ContaboApiError("contabo api timed out", 0, true);
    throw new ContaboApiError("contabo api unreachable", 0);
  } finally {
    clearTimeout(timer);
  }
}

export function parseLogin(credential: string): ContaboLogin | null {
  try {
    const o = JSON.parse(credential) as Partial<Record<keyof ContaboLogin, unknown>> | null;
    const { clientId, clientSecret, apiUser, apiPassword } = o ?? {};
    const all = [clientId, clientSecret, apiUser, apiPassword];
    return all.every((v) => typeof v === "string" && v) ? ({ clientId, clientSecret, apiUser, apiPassword } as ContaboLogin) : null;
  } catch {
    return null;
  }
}

const keyOf = (credential: string): string => createHash("sha256").update(credential).digest("hex");

/** Contabo's instance ids are positive integers; anything else is refused before it can shape a URL path. */
function pathId(id: string): string {
  if (!/^[1-9]\d{0,18}$/.test(id)) throw new ContaboApiError("invalid contabo server id", 422);
  return id;
}

/** Contabo's status words in the words the panel knows; one it does not know is passed on as it is. */
const STATUS: Record<string, string> = {
  stopped: "off", rescue: "running", provisioning: "initializing", manual_provisioning: "initializing", installing: "initializing", reset_password: "initializing",
};

function toState(i: ContaboInstance): ProviderServerState {
  const status = typeof i.status === "string" ? i.status.toLowerCase() : "unknown";
  return {
    providerServerId: String(i.instanceId),
    name: i.displayName || i.name || "",
    status: Object.prototype.hasOwnProperty.call(STATUS, status) ? STATUS[status] : status,
    locked: false,
    rescueEnabled: status === "rescue",
    publicIpv4: i.ipConfig?.v4?.ip || null,
    publicIpv6: i.ipConfig?.v6?.ip || null,
  };
}

function redact(text: string, credential: string, token: string): string {
  const login = parseLogin(credential);
  return [token, login?.clientSecret, login?.apiPassword].reduce<string>((t, secret) => (secret ? t.split(secret).join("[redacted]") : t), text);
}
