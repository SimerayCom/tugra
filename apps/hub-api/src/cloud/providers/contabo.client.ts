import { Injectable } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { contaboImageName, contaboProduct, contaboRegion, CONTABO_PERIOD_MONTHS } from "../contabo-catalog";
import { OrderOutcomeUnknownError } from "./cloud-provider.interface";
import type {
  CloudOobProvider,
  CloudServerCreateOpts,
  CloudServerCreateResult,
  CloudServerCreator,
  OobPowerAction,
  ProviderActionResult,
  ProviderFirewall,
  ProviderServerState,
  ProviderSnapshot,
  ProviderUpgradeOffer,
} from "./cloud-provider.interface";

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
 * Contabo API client: ordering a server, and the servers of an account with their power, snapshots and firewall assignment, and the
 * upgrade offers (read only). An order starts a paid contract and the API names no price: ProvisioningService asks for the listed one to be
 * confirmed first. Upgrading a server has no documented call and ending a contract is left to Contabo's control panel. The credential is the JSON of a ContaboLogin, passed to every method and never kept: only the access
 * token it was traded for is, under the credential's hash, until it runs out. Nothing of either is put into a thrown message.
 */
@Injectable()
export class ContaboApiClient implements CloudServerCreator, CloudOobProvider {
  readonly name = "contabo";
  readonly features = { rescue: false, console: false, snapshots: true, firewalls: true, upgradeOffers: true };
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

  /**
   * Orders a server on the shortest contract. Sent once: Contabo has no way to repeat an order safely, so when its answer is missing or not
   * clear, OrderOutcomeUnknownError says that the server may exist. Everything that can fail beforehand (the login, the image) fails first.
   */
  async createServer(credential: string, opts: CloudServerCreateOpts): Promise<CloudServerCreateResult> {
    const [productId, region, imageName] = [contaboProduct(opts.serverType), contaboRegion(opts.location), contaboImageName(opts.image)];
    if (!productId || !region || !imageName) throw new ContaboApiError("unknown contabo server type, location or image", 422);
    const imageId = await this.standardImage(credential, imageName);
    let res: { data?: ContaboInstance[] };
    try {
      res = await this.request("POST", "/compute/instances", credential, {
        productId, region, imageId, period: CONTABO_PERIOD_MONTHS, displayName: opts.name.slice(0, 255), userData: opts.userData,
      });
    } catch (e) {
      if (e instanceof ContaboApiError && (e.status === 0 || e.status >= 500)) throw new OrderOutcomeUnknownError("contabo gave no clear answer to the order");
      throw e;
    }
    const created = res?.data?.[0];
    if (!created?.instanceId) throw new OrderOutcomeUnknownError("contabo did not return the number of the new server");
    // the address is assigned while the server is set up: the agent brings it when it connects
    return { providerServerId: String(created.instanceId), publicIp: created.ipConfig?.v4?.ip || null, publicIpv6: created.ipConfig?.v6?.ip || null };
  }

  private async standardImage(credential: string, name: string): Promise<string> {
    const rows = await this.pages<{ imageId?: unknown; name?: unknown }>("/compute/images", credential, { query: "standardImage=true" });
    const found = rows.find((i) => typeof i?.name === "string" && i.name.toLowerCase() === name);
    if (typeof found?.imageId !== "string" || !found.imageId) throw new ContaboApiError(`contabo offers no image called ${name}`, 404);
    return found.imageId;
  }

  async getServerState(credential: string, providerServerId: string): Promise<ProviderServerState> {
    const res = await this.request<{ data?: ContaboInstance[] }>("GET", `/compute/instances/${pathId(providerServerId)}`, credential);
    const found = res?.data?.[0];
    if (!found?.instanceId) throw new ContaboApiError("contabo did not return the server", 502);
    return toState(found);
  }

  async listServers(credential: string): Promise<ProviderServerState[]> {
    const rows = await this.pages<ContaboInstance>("/compute/instances", credential);
    return rows.filter((i) => i?.instanceId).map(toState);
  }

  /** start | stop (cuts power) | restart (hard) | shutdown (graceful). Contabo confirms the order, not that it was carried out. */
  async power(credential: string, providerServerId: string, action: OobPowerAction): Promise<ProviderActionResult> {
    const command = POWER_ENDPOINT[action];
    await this.request("POST", `/compute/instances/${pathId(providerServerId)}/actions/${command}`, credential);
    return { id: "", status: "running", command };
  }

  async listSnapshots(credential: string, providerServerId: string): Promise<ProviderSnapshot[]> {
    const rows = await this.pages<unknown>(`/compute/instances/${pathId(providerServerId)}/snapshots`, credential);
    return rows.map(toSnapshot).filter((s): s is ProviderSnapshot => s !== null);
  }

  async getSnapshot(credential: string, providerServerId: string, snapshotId: string): Promise<ProviderSnapshot> {
    const res = await this.request<{ data?: unknown[] }>("GET", snapshotPath(providerServerId, snapshotId), credential);
    const found = toSnapshot(res?.data?.[0]);
    if (!found) throw new ContaboApiError("contabo did not return the snapshot", 502);
    return found;
  }

  async createSnapshot(credential: string, providerServerId: string, name: string, description?: string): Promise<void> {
    await this.request("POST", `/compute/instances/${pathId(providerServerId)}/snapshots`, credential, { name, ...(description ? { description } : {}) });
  }

  async deleteSnapshot(credential: string, providerServerId: string, snapshotId: string): Promise<void> {
    await this.request("DELETE", snapshotPath(providerServerId, snapshotId), credential);
  }

  /** Contabo also deletes every snapshot newer than the one rolled back to. */
  async rollbackSnapshot(credential: string, providerServerId: string, snapshotId: string): Promise<void> {
    await this.request("POST", `${snapshotPath(providerServerId, snapshotId)}/rollback`, credential, {});
  }

  async listFirewalls(credential: string): Promise<ProviderFirewall[]> {
    const rows = await this.pages<unknown>("/firewalls", credential);
    return rows.map(toFirewall).filter((f): f is ProviderFirewall => f !== null);
  }

  async getFirewall(credential: string, firewallId: string): Promise<ProviderFirewall> {
    const res = await this.request<{ data?: unknown[] }>("GET", `/firewalls/${uuid(firewallId)}`, credential);
    const found = toFirewall(res?.data?.[0]);
    if (!found) throw new ContaboApiError("contabo did not return the firewall", 502);
    return found;
  }

  async assignFirewall(credential: string, firewallId: string, providerServerId: string): Promise<void> {
    await this.request("POST", `/firewalls/${uuid(firewallId)}/instances/${pathId(providerServerId)}`, credential);
  }

  async unassignFirewall(credential: string, firewallId: string, providerServerId: string): Promise<void> {
    await this.request("DELETE", `/firewalls/${uuid(firewallId)}/instances/${pathId(providerServerId)}`, credential);
  }

  /** What the server could be upgraded to. The upgrade itself is not offered here: it costs money, and the API documents no call for it. */
  async listUpgradeOffers(credential: string, providerServerId: string): Promise<ProviderUpgradeOffer[]> {
    const res = await this.request<{ data?: unknown[] }>("GET", `/compute/instances/${pathId(providerServerId)}/products/available`, credential);
    return (Array.isArray(res?.data) ? res.data : []).map(toOffer).filter((o): o is ProviderUpgradeOffer => o !== null);
  }

  /** Every page of a list, bounded. `whole`: a list past the bound is a failure instead of being cut. */
  async pages<T>(path: string, credential: string, opts: { query?: string; maxPages?: number; whole?: boolean } = {}): Promise<T[]> {
    const out: T[] = [];
    const maxPages = opts.maxPages ?? LIST_MAX_PAGES;
    for (let page = 1; page <= maxPages; page++) {
      const res = await this.request<{ data?: T[]; _pagination?: { totalPages?: number } }>("GET", `${path}?page=${page}&size=${LIST_PER_PAGE}${opts.query ? `&${opts.query}` : ""}`, credential);
      if (Array.isArray(res?.data)) out.push(...res.data);
      else if (opts.whole) throw new ContaboApiError("contabo sent an answer that could not be read", 502);
      if (page >= (res?._pagination?.totalPages ?? 1)) return out;
    }
    if (opts.whole) throw new ContaboApiError("the list at contabo is too long to read", 413);
    return out;
  }

  /** One signed-in call. `path` is built by this class and ContaboDnsClient, never taken from a caller as it is. */
  async request<T = unknown>(method: string, path: string, credential: string, body?: object): Promise<T> {
    const key = keyOf(credential);
    for (let attempt = 1; ; attempt++) {
      const token = await this.accessToken(credential, key);
      const res = await send(`${CONTABO_API_BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-request-id": randomUUID() },
        ...(body ? { body: JSON.stringify(body) } : {}),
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

/** Snapshot ids are short words (e.g. "snap1628603855"): nothing that could leave its path segment gets through. */
function snapshotPath(providerServerId: string, snapshotId: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(snapshotId)) throw new ContaboApiError("invalid contabo snapshot id", 422);
  return `/compute/instances/${pathId(providerServerId)}/snapshots/${snapshotId}`;
}

/** Firewall ids are UUIDs. */
function uuid(id: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new ContaboApiError("invalid contabo firewall id", 422);
  return id;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const strings = (v: unknown): string[] => list(v).filter((x): x is string => typeof x === "string");

function toSnapshot(v: unknown): ProviderSnapshot | null {
  const s = obj(v);
  if (!str(s.snapshotId)) return null;
  return {
    id: str(s.snapshotId),
    name: str(s.name),
    description: str(s.description),
    createdAt: str(s.createdDate) || null,
    autoDeleteAt: str(s.autoDeleteDate) || null,
    imageName: str(s.imageName) || null,
  };
}

/** A missing field never reads as "open": a rule without a protocol, action or status lets nothing through here. */
function toFirewall(v: unknown): ProviderFirewall | null {
  const f = obj(v);
  if (!str(f.firewallId)) return null;
  return {
    id: str(f.firewallId),
    name: str(f.name),
    description: str(f.description),
    active: f.status === "active",
    serverIds: list(f.instances).map((i) => String(obj(i).instanceId ?? "")).filter(Boolean),
    rules: list(obj(f.rules).inbound).map((entry) => {
      const r = obj(entry);
      const src = obj(r.srcCidr);
      return {
        name: str(r.displayName),
        protocol: typeof r.protocol === "string" ? r.protocol.toLowerCase() : "unknown",
        ports: strings(r.destPorts),
        sources: [...strings(src.ipv4), ...strings(src.ipv6)],
        action: str(r.action),
        active: r.status === "active",
      };
    }),
  };
}

/** The server's own plan is in the answer too (`current`); it is not an offer. */
function toOffer(v: unknown): ProviderUpgradeOffer | null {
  const p = obj(v);
  if (!str(p.productId) || p.current === true) return null;
  return {
    productId: str(p.productId),
    name: str(p.frontendName) || str(p.name) || str(p.productId),
    category: str(p.category) || null,
    cpuCores: num(p.cpuCores),
    ramGb: num(p.ramSizeGb),
    diskGb: num(p.diskSizeGb),
    price: num(p.vsPrice),
    priceDifference: num(p.priceDifferenceWithoutStorageExtension),
    priceDifferenceWithStorage: num(p.priceDifferenceWithStorageExtension),
    locationChangeRequired: p.locationChangeRequired === true,
  };
}

function redact(text: string, credential: string, token: string): string {
  const login = parseLogin(credential);
  return [token, login?.clientSecret, login?.apiPassword].reduce<string>((t, secret) => (secret ? t.split(secret).join("[redacted]") : t), text);
}
