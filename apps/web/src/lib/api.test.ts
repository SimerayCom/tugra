import { describe, it, expect, afterEach, vi } from "vitest";
import { apiFetch, api, ApiError } from "./api";
import { HUB_UNREACHABLE_CODE, subscribeHubDown } from "./hub-connection";

function jsonRes(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("apiFetch 401 → cookie refresh → retry", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refreshes on 401 (cookie-based) and retries the request, always with credentials", async () => {
    const calls: { url: string; auth: string | null; credentials?: RequestCredentials }[] = [];
    let serverHits = 0;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url: String(url),
        auth: new Headers(init?.headers).get("authorization"),
        credentials: init?.credentials,
      });
      if (String(url).endsWith("/auth/refresh")) return jsonRes(200, { accessToken: "a", refreshToken: "b" });
      serverHits += 1;
      return serverHits === 1 ? jsonRes(401, { message: "expired" }) : jsonRes(200, { ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);

    const out = await apiFetch<{ ok: boolean }>("/servers");
    expect(out.ok).toBe(true);
    // No Authorization header is ever sent — auth is the cookie.
    expect(calls.every((c) => c.auth === null)).toBe(true);
    // Every request opts into credentials so the cookie rides along.
    expect(calls.every((c) => c.credentials === "include")).toBe(true);
    // Exactly one refresh, and /servers is called twice (401 then retry).
    expect(calls.filter((c) => c.url.endsWith("/auth/refresh"))).toHaveLength(1);
    expect(calls.filter((c) => c.url.endsWith("/servers"))).toHaveLength(2);
    // Same-origin proxy path, under the versioned /api/v1 base.
    expect(calls[0].url).toBe("/api/v1/servers");
  });

  it("treats a refresh the hub reports as already rotated by another tab as success and retries", async () => {
    let serverHits = 0;
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(String(url));
      if (String(url).endsWith("/auth/refresh")) return jsonRes(401, { code: "refresh_rotated", message: "session already refreshed" });
      serverHits += 1;
      return serverHits === 1 ? jsonRes(401, { message: "expired" }) : jsonRes(200, { ok: true });
    }));
    await expect(apiFetch<{ ok: boolean }>("/servers")).resolves.toEqual({ ok: true });
    expect(urls.filter((u) => u.endsWith("/servers"))).toHaveLength(2);
  });

  it("with a cross-tab lock, skips its own refresh when another tab refreshed moments ago", async () => {
    window.localStorage.setItem("tg_refreshed_at", String(Date.now()));
    vi.stubGlobal("navigator", { ...navigator, locks: { request: (_n: string, cb: () => Promise<boolean>) => cb() } });
    let serverHits = 0;
    const urls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      urls.push(String(url));
      serverHits += 1;
      return serverHits === 1 ? jsonRes(401, { message: "expired" }) : jsonRes(200, { ok: true });
    }));
    await expect(apiFetch<{ ok: boolean }>("/servers")).resolves.toEqual({ ok: true });
    expect(urls.some((u) => u.endsWith("/auth/refresh"))).toBe(false);
    window.localStorage.removeItem("tg_refreshed_at");
  });

  it("sends the X-CSRF-Token header (from the tg_csrf cookie) on mutations", async () => {
    document.cookie = "tg_csrf=csrf-abc";
    let csrf: string | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        csrf = new Headers(init?.headers).get("x-csrf-token");
        return jsonRes(200, { ok: true });
      }),
    );
    await apiFetch("/apps/x/stop", { method: "POST" }, false);
    expect(csrf).toBe("csrf-abc");
  });

  it("throws ApiError on non-ok without refresh", async () => {
    const fetchMock = vi.fn(async () => jsonRes(409, { message: "conflict" }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(apiFetch("/x", {}, false)).rejects.toThrow(/conflict/);
  });
});

describe("api.listChannelEvents (single-source event list)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("GETs the canonical event list from /channels/events", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      seen.push(String(url));
      return jsonRes(200, { events: ["deploy_failed", "backup_failed"] });
    }));
    const out = await api.listChannelEvents();
    expect(out.events).toContain("backup_failed");
    expect(seen[0]).toBe("/api/v1/channels/events");
  });
});

describe("api.getInstanceStatus (public onboarding status)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("GETs /instance/status and does NOT retry/refresh on 401", async () => {
    const seen: string[] = [];
    let hits = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      seen.push(String(url));
      hits += 1;
      // If a refresh were attempted this endpoint would be hit twice; assert it's not.
      return jsonRes(200, { initialized: false, allowRegistration: true, edition: "community", ssoEnabled: false, mailConfigured: false });
    }));
    const out = await api.getInstanceStatus();
    expect(out).toEqual({ initialized: false, allowRegistration: true, edition: "community", ssoEnabled: false, mailConfigured: false });
    expect(out.mailConfigured).toBe(false);
    expect(seen[0]).toBe("/api/v1/instance/status");
    expect(hits).toBe(1);
    expect(seen.some((u) => u.endsWith("/auth/refresh"))).toBe(false);
  });
});

describe("api instance settings (owner)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("GET /instance/settings and PATCH with the patch body", async () => {
    const calls: { url: string; method?: string; body?: string }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method, body: init?.body as string | undefined });
      return jsonRes(200, { apiEnabled: true, apiAllowedIps: ["10.0.0.0/8"] });
    }));
    await api.getInstanceSettings();
    await api.updateInstanceSettings({ apiEnabled: false, apiAllowedIps: ["1.2.3.4"] });
    expect(calls[0]).toMatchObject({ url: "/api/v1/instance/settings" });
    expect(calls[1]).toMatchObject({ url: "/api/v1/instance/settings", method: "PATCH" });
    expect(JSON.parse(calls[1].body!)).toEqual({ apiEnabled: false, apiAllowedIps: ["1.2.3.4"] });
  });
});

describe("api.deleteApp (cleanup query)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const urlFor = async (opts?: Parameters<typeof api.deleteApp>[1]) => {
    const fetchMock = vi.fn(async () => jsonRes(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await api.deleteApp("a1", opts);
    return String((fetchMock.mock.calls[0] as unknown as [string])[0]);
  };
  it("sends no query by default, and only the flags that are set", async () => {
    expect(await urlFor()).toMatch(/\/apps\/a1$/);
    expect(await urlFor({ keepVolumes: true, removeImages: true, pruneNetworks: true, pruneBuildCache: true })).toMatch(/\/apps\/a1\?keepVolumes=1&removeImages=1&pruneNetworks=1&pruneBuildCache=1$/);
    expect(await urlFor({ pruneBuildCache: true })).toMatch(/\/apps\/a1\?pruneBuildCache=1$/);
  });
});

describe("api image-update calls", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("setImageUpdateCheck PUTs {enabled} and checkImageUpdate POSTs with no body", async () => {
    const fetchMock = vi.fn(async (_u: string, _i?: RequestInit) => jsonRes(200, { ok: true, imageUpdate: { state: "up_to_date" } }));
    vi.stubGlobal("fetch", fetchMock);
    await api.setImageUpdateCheck("a1", false);
    const [u1, i1] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(u1).toBe("/api/v1/apps/a1/image-update-check");
    expect(i1.method).toBe("PUT");
    expect(JSON.parse(String(i1.body))).toEqual({ enabled: false });
    const r = await api.checkImageUpdate("a1");
    const [u2, i2] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    expect(u2).toBe("/api/v1/apps/a1/image-update-check");
    expect(i2.method).toBe("POST");
    expect(i2.body).toBeUndefined();
    expect(r.imageUpdate.state).toBe("up_to_date");
  });
});

describe("container labels client", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("getAppLabels GETs /apps/:id/labels", async () => {
    const fetchMock = vi.fn(async () => jsonRes(200, { engine: "docker", custom: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const v = await api.getAppLabels("a1");
    expect(v.engine).toBe("docker");
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe("/api/v1/apps/a1/labels");
  });

  it("setAppCustomLabels PUTs the full map under `labels`; {} is the reset", async () => {
    const fetchMock = vi.fn(async () => jsonRes(200, { ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    await api.setAppCustomLabels("a1", { team: "core" });
    await api.setAppCustomLabels("a1", {});
    const calls = fetchMock.mock.calls as unknown as [string, RequestInit][];
    expect(calls[0][0]).toBe("/api/v1/apps/a1/custom-labels");
    expect(calls[0][1].method).toBe("PUT");
    expect(JSON.parse(String(calls[0][1].body))).toEqual({ labels: { team: "core" } });
    expect(JSON.parse(String(calls[1][1].body))).toEqual({ labels: {} });
  });
});

describe("hub unreachable / restarting mapping", () => {
  afterEach(() => vi.unstubAllGlobals());
  const FRIENDLY = "Hub is restarting or unreachable — retrying…";

  it("maps a network failure (TypeError: Failed to fetch) to the friendly message and signals the banner", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Failed to fetch"); }));
    const seen = vi.fn();
    const off = subscribeHubDown(seen);
    const err = await apiFetch("/servers").catch((e: unknown) => e);
    off();
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe(FRIENDLY);
    expect((err as ApiError).code).toBe(HUB_UNREACHABLE_CODE);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("maps a non-deliberate abort (timeout) but passes a caller-initiated abort through untouched", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new DOMException("timed out", "AbortError"); }));
    const timeout = await apiFetch("/x").catch((e: unknown) => e);
    expect((timeout as ApiError).message).toBe(FRIENDLY);

    const ctrl = new AbortController();
    ctrl.abort();
    const seen = vi.fn();
    const off = subscribeHubDown(seen);
    const deliberate = await apiFetch("/x", { signal: ctrl.signal }).catch((e: unknown) => e);
    off();
    expect(deliberate).toBeInstanceOf(DOMException);
    expect(seen).not.toHaveBeenCalled();
  });

  it.each([502, 503, 504])("maps a proxy HTTP %i (non-JSON body) to the friendly message", async (status) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>Bad Gateway</html>", { status, headers: { "content-type": "text/html" } })));
    const seen = vi.fn();
    const off = subscribeHubDown(seen);
    const err = await apiFetch("/servers").catch((e: unknown) => e);
    off();
    expect((err as ApiError).status).toBe(status);
    expect((err as ApiError).message).toBe(FRIENDLY);
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("keeps the hub's own JSON 503 message and does not trip the banner", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(503, { message: "agent gateway timeout" })));
    const seen = vi.fn();
    const off = subscribeHubDown(seen);
    const err = await apiFetch("/servers").catch((e: unknown) => e);
    off();
    expect((err as ApiError).message).toBe("agent gateway timeout");
    expect(seen).not.toHaveBeenCalled();
  });

  it("leaves ordinary errors alone (404 keeps its status text)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(404, { message: "nope" })));
    const err = await apiFetch("/servers").catch((e: unknown) => e);
    expect((err as ApiError).message).toBe("nope");
  });
});

describe("api.createServer: the name is optional", () => {
  afterEach(() => vi.unstubAllGlobals());

  const sentBody = async (name: string | undefined) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => jsonRes(201, { server: { id: "s1" }, enrollToken: "e", installCommand: "c" }));
    vi.stubGlobal("fetch", fetchMock);
    await api.createServer(name, "t1");
    return JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
  };

  it("omits a blank name so the hub uses the host's own hostname", async () => {
    expect(await sentBody("")).toEqual({ teamId: "t1" });
    expect(await sentBody("   ")).toEqual({ teamId: "t1" });
    expect(await sentBody(undefined)).toEqual({ teamId: "t1" });
  });
  it("sends a typed name trimmed", async () => {
    expect(await sentBody(" web-1 ")).toEqual({ name: "web-1", teamId: "t1" });
  });
});

describe("api.importConnectAgent (Coolify through the agent on its host)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts a team and a server to the agent route, with no token and no URL in the body", async () => {
    const seen: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return jsonRes(200, { sessionId: "s1", expiresAt: "2026-11-26T11:00:00Z", read: { transport: "agent", agentServerId: "srv1", schemaVersion: null, coolifyImage: null, readAt: "2026-11-26T10:00:00Z", counts: { teams: 1, projects: 0, servers: 1, applications: 0, databases: 0, services: 0 } } });
      }),
    );
    const out = await api.importConnectAgent({ teamId: "t1", serverId: "srv1" });
    expect(seen[0].url).toBe("/api/v1/import/connect-agent");
    expect(seen[0].body).toEqual({ sourceKind: "coolify", teamId: "t1", serverId: "srv1" });
    expect(out.read.counts.servers).toBe(1);
  });
});

describe("api.register time zone", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the browser's IANA zone so the first owner's zone becomes the hub default", async () => {
    const fetchMock = vi.fn(async () => jsonRes(200, { user: { id: "u1" }, tokens: { accessToken: "a", refreshToken: "b" } }));
    vi.stubGlobal("fetch", fetchMock);
    await api.register("owner@x.co", "supersecret1", "Owner");
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body).toMatchObject({ email: "owner@x.co", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  });

  it("an explicit zone wins", async () => {
    const fetchMock = vi.fn(async () => jsonRes(200, { user: { id: "u1" }, tokens: { accessToken: "a", refreshToken: "b" } }));
    vi.stubGlobal("fetch", fetchMock);
    await api.register("owner@x.co", "supersecret1", undefined, undefined, "Asia/Tokyo");
    const body = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body));
    expect(body.timezone).toBe("Asia/Tokyo");
  });
});
