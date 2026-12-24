import { BadRequestException, ConflictException } from "@nestjs/common";
import { PanelDomainService, PANEL_DOMAIN_STATUS_KEY, PANEL_DOMAIN_UPDATER_KEY } from "./panel-domain.service";
import { PANEL_PENDING_KEY } from "../proxy-config/panel-pending";
import { UPDATE_LOCK_KEY, UPDATE_QUEUE_KEY } from "../update/updater.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { ConfigService } from "@nestjs/config";
import type { RedisService } from "../redis/redis.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import type { AuditService } from "../audit/audit.service";
import type { InstanceSettingsService } from "../instance/instance-settings.service";
import type { ProxyService } from "./proxy.service";
import type { AgentEndpointsService } from "./agent-endpoints.service";

type Opts = {
  env?: Record<string, string | undefined>;
  local?: { id: string; status: string; publicIp?: string | null } | null;
  certAfterPolls?: number; // the probe answers CERT:1 from this poll on (default 1); Infinity = never
  dbAcmeEmail?: string | null;
};

const ONLINE = { id: "s-local", status: "ONLINE", publicIp: "203.0.113.9" };

function make(o: Opts = {}) {
  const store = new Map<string, string>();
  const queue: string[] = [];
  const seenAtQueue: string[] = [];
  const redis = {
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => void store.set(k, v)),
    del: jest.fn(async (...ks: string[]) => void ks.forEach((k) => store.delete(k))),
    firstInWindow: jest.fn(async (k: string) => {
      if (store.has(k)) return false;
      store.set(k, "1");
      return true;
    }),
    client: {
      // the status the hub has recorded at the moment a job lands in the queue (the updater checks it before applying)
      lpush: jest.fn(async (_k: string, v: string) => {
        seenAtQueue.push(store.get(PANEL_DOMAIN_STATUS_KEY) ?? "");
        queue.push(v);
      }),
      lrem: jest.fn(async (_k: string, _n: number, v: string) => {
        let removed = 0;
        for (let i = queue.length - 1; i >= 0; i--) if (queue[i] === v) (queue.splice(i, 1), removed++);
        return removed;
      }),
    },
  } as unknown as RedisService;
  const server = "local" in o ? o.local : ONLINE;
  const prisma = {
    server: {
      findFirst: jest.fn().mockResolvedValue(server),
      findUnique: jest.fn().mockResolvedValue(server ? { publicIp: server.publicIp ?? null } : null),
    },
  } as unknown as PrismaService;
  const env: Record<string, string | undefined> = { WEB_PUBLIC_URL: "http://203.0.113.9", PANEL_IP_ROUTE: "1", ...(o.env ?? {}) };
  const config = { get: (k: string) => env[k] } as unknown as ConfigService;
  let polls = 0;
  const after = o.certAfterPolls ?? 1;
  const sendCommand = jest.fn(async (_id: string, cmd: string) => {
    if (cmd.includes("CERT:")) {
      polls += 1;
      return { exitCode: 0, output: polls >= after ? "CERT:1" : "CERT:0" };
    }
    return { exitCode: 0, output: "acme: Unable to obtain ACME certificate for domain: some detail" };
  });
  const agentWs = { sendCommand } as unknown as AgentWsServer;
  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const settings = {
    get: jest.fn().mockResolvedValue({ acmeEmail: o.dbAcmeEmail ?? null }),
    update: jest.fn().mockResolvedValue(undefined),
    acmeEmailFor: jest.fn().mockImplementation(async (e?: string) => (e && e.trim() ? e.trim() : (o.dbAcmeEmail ?? undefined))),
  } as unknown as InstanceSettingsService;
  const proxy = { ensureProxy: jest.fn().mockResolvedValue(undefined) } as unknown as ProxyService;
  // The agent-endpoints collaborator is recorded in ONE call log so the tests can assert the order against the proxy + the queue.
  const calls: string[] = [];
  (proxy.ensureProxy as jest.Mock).mockImplementation(async () => void calls.push("ensureProxy"));
  const endpoints = {
    ensureIpTls: jest.fn(async () => void calls.push("ensureIpTls")),
    planMove: jest.fn(async (t: unknown) => ({ primary: { url: "wss://primary/agent" }, fallbacks: [{ url: "wss://old/agent" }], target: t })),
    beginMove: jest.fn(async () => (calls.push("beginMove"), { total: 2, moved: 2 })),
    markSwitched: jest.fn(async () => void calls.push("markSwitched")),
    cancelMove: jest.fn(async () => void calls.push("cancelMove")),
    release: jest.fn(async () => void calls.push("release")),
    status: jest.fn().mockResolvedValue(null),
  } as unknown as AgentEndpointsService;
  const svc = new PanelDomainService(prisma, config, redis, agentWs, audit, settings, proxy, endpoints);
  svc.timing = { certTimeout: 30, certPoll: 1, ackTimeout: 40, applyTimeout: 80, watchPoll: 1_000_000, settleTries: 1 };
  const job = () => JSON.parse(store.get(PANEL_DOMAIN_STATUS_KEY) ?? "null");
  const runner = () => (svc as unknown as { runner: Promise<void> | null }).runner;
  (redis.client.lpush as jest.Mock).mockImplementation(async (_k: string, v: string) => {
    calls.push("enqueue");
    seenAtQueue.push(store.get(PANEL_DOMAIN_STATUS_KEY) ?? "");
    queue.push(v);
  });
  return { svc, store, queue, seenAtQueue, redis, sendCommand, audit, settings, proxy, endpoints, calls, job, runner };
}

describe("PanelDomainService.set", () => {
  it("rejects an invalid domain / a placeholder email before touching anything", async () => {
    const { svc, proxy, store } = make();
    await expect(svc.set("u1", { domain: "http://x.com" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.set("u1", { domain: "1.2.3.4" })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.set("u1", { domain: "panel.example.com", acmeEmail: "admin@example.com" })).rejects.toBeInstanceOf(BadRequestException);
    expect(proxy.ensureProxy).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("rejects an email the update helper would refuse (so it is never saved or half-applied)", async () => {
    const { svc, settings, store, proxy } = make();
    for (const bad of ["o'brien@real-domain.io", "a$b@real-domain.io", "a&b@real-domain.io"]) {
      await expect(svc.set("u1", { domain: "panel.example.com", acmeEmail: bad })).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(settings.update).not.toHaveBeenCalled();
    expect(proxy.ensureProxy).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  });

  it("a failure before any job exists releases the lock (a retry is not told 'already running' for 15 minutes)", async () => {
    const m = make();
    (m.settings.update as jest.Mock).mockRejectedValueOnce(new Error("db down"));
    await expect(m.svc.set("u1", { domain: "panel.example.com", acmeEmail: "ops@real-domain.io" })).rejects.toThrow("db down");
    expect(m.store.has("instance:panel-domain:lock")).toBe(false);
    await m.svc.set("u1", { domain: "panel.example.com", acmeEmail: "ops@real-domain.io" }); // the retry goes through
    await m.runner();
    expect(m.queue).toHaveLength(1);
  });

  it("happy path: proxy first, certificate verified, THEN the updater job; the pending router is stored; audited; email optional", async () => {
    const { svc, proxy, queue, store, job, runner, audit, settings, sendCommand } = make();
    const st = await svc.set("u1", { domain: "Panel.Example.com" });
    expect(st.job.action).toBe("set");
    await runner();
    expect(proxy.ensureProxy).toHaveBeenCalledWith("s-local"); // non-force: recreates only when the config changed
    expect(JSON.parse(store.get(PANEL_PENDING_KEY) as string)).toEqual({ domain: "panel.example.com" });
    // the ACME store was probed for exactly this host (validated: safe inside the quoted pattern)
    expect(sendCommand.mock.calls[0][1]).toContain(`"main": *"panel.example.com"`);
    expect(queue).toHaveLength(1);
    const payload = JSON.parse(queue[0]);
    expect(payload).toMatchObject({ action: "panel-domain", domain: "panel.example.com", acmeEmail: "", publicIp: "" });
    expect(payload.jobId).toBe(job().jobId);
    expect(/^\d+$/.test(payload.requestedAt)).toBe(true);
    expect(job().phase).toBe("switching");
    expect(settings.update).not.toHaveBeenCalled(); // no email given, none stored
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ actor: "u1", action: "instance.panel_domain.set", target: "panel.example.com" }));
  });

  it("stores a given email in the settings (unless ACME_EMAIL is set in the env, which stays authoritative) and forwards it", async () => {
    const a = make();
    await a.svc.set("u1", { domain: "panel.example.com", acmeEmail: "ops@real-domain.io" });
    await a.runner();
    expect(a.settings.update).toHaveBeenCalledWith({ acmeEmail: "ops@real-domain.io" });
    expect(JSON.parse(a.queue[0]).acmeEmail).toBe("ops@real-domain.io");

    const b = make({ env: { ACME_EMAIL: "env@real-domain.io" } });
    await b.svc.set("u1", { domain: "panel.example.com", acmeEmail: "ops@real-domain.io" });
    await b.runner();
    expect(b.settings.update).not.toHaveBeenCalled();
    expect(JSON.parse(b.queue[0]).acmeEmail).toBe("env@real-domain.io");
  });

  it("ROLLBACK when the certificate never appears: pending dropped, proxy re-rendered, lock released, nothing queued, reason + log tail kept", async () => {
    const { svc, proxy, queue, store, job, runner, audit } = make({ certAfterPolls: Infinity });
    await svc.set("u1", { domain: "panel.example.com" });
    await runner();
    expect(queue).toHaveLength(0); // the URL was never switched: the old one kept working
    expect(store.has(PANEL_PENDING_KEY)).toBe(false);
    expect(store.has("instance:panel-domain:lock")).toBe(false);
    expect(proxy.ensureProxy).toHaveBeenCalledTimes(2); // add the new host, then re-render without it
    expect(job()).toMatchObject({ phase: "failed", code: "cert_timeout" });
    expect(job().detail).toContain("Unable to obtain ACME certificate");
    expect(audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance.panel_domain.failed" }));
    // and the owner can simply try again
    const again = await svc.set("u1", { domain: "panel.example.com" });
    expect(again.job.phase).not.toBe("failed");
    await runner();
  });

  it("ROLLBACK when the proxy cannot be configured (e.g. port 80 taken): proxy_failed with the reason", async () => {
    const { svc, proxy, job, runner, queue } = make();
    (proxy.ensureProxy as jest.Mock).mockRejectedValueOnce(new Error("docker: port is already allocated"));
    await svc.set("u1", { domain: "panel.example.com" });
    await runner();
    expect(job()).toMatchObject({ phase: "failed", code: "proxy_failed", error: "docker: port is already allocated" });
    expect(queue).toHaveLength(0);
  });

  it("is idempotent: the host already served, or the same change already running, starts nothing new", async () => {
    const served = make({ env: { WEB_PUBLIC_URL: "https://panel.example.com" } });
    const st = await served.svc.set("u1", { domain: "panel.example.com" });
    expect(st.domain).toBe("panel.example.com");
    expect(served.proxy.ensureProxy).not.toHaveBeenCalled();

    const m = make();
    m.svc.timing = { ...m.svc.timing, ackTimeout: 60_000 }; // the first change stays in flight, however slow the machine is
    await m.svc.set("u1", { domain: "panel.example.com" });
    await m.svc.set("u1", { domain: "panel.example.com" }); // a retry / double click
    await m.runner();
    expect(m.queue).toHaveLength(1);
    await expect(m.svc.set("u1", { domain: "other.example.com" })).rejects.toBeInstanceOf(ConflictException); // a DIFFERENT change in flight
  });

  it("refuses while the local server is offline, there is no local server, or an update is running", async () => {
    await expect(make({ local: { id: "s", status: "OFFLINE" } }).svc.set("u", { domain: "panel.example.com" })).rejects.toBeInstanceOf(ConflictException);
    await expect(make({ local: null }).svc.set("u", { domain: "panel.example.com" })).rejects.toBeInstanceOf(BadRequestException);
    const m = make();
    m.store.set(UPDATE_LOCK_KEY, "1");
    await expect(m.svc.set("u", { domain: "panel.example.com" })).rejects.toBeInstanceOf(ConflictException);
    expect(m.proxy.ensureProxy).not.toHaveBeenCalled();
  });
});

describe("PanelDomainService.reconcile (driven by the panel's poll)", () => {
  async function switching(o: Opts = {}) {
    const m = make(o);
    await m.svc.set("u1", { domain: "panel.example.com" });
    await m.runner();
    return m;
  }

  it("updater applied => the NEW hub settles: stored domain, pending dropped, router re-rendered, done; only once", async () => {
    const m = await switching();
    m.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: m.job().jobId, phase: "applied", error: null }));
    m.proxy.ensureProxy = jest.fn().mockResolvedValue(undefined);
    await m.svc.reconcile();
    await m.svc.reconcile(); // a second poll must not settle twice
    expect(m.settings.update).toHaveBeenCalledTimes(1);
    expect(m.settings.update).toHaveBeenCalledWith({ panelDomain: "panel.example.com" });
    expect(m.store.has(PANEL_PENDING_KEY)).toBe(false);
    expect(m.job().phase).toBe("done");
    expect(m.store.has("instance:panel-domain:lock")).toBe(false);
    await new Promise((r) => setImmediate(r));
    expect(m.proxy.ensureProxy).toHaveBeenCalled();
  });

  it("an update from a DIFFERENT job id is ignored (a stale status key can never finish this change)", async () => {
    const m = await switching();
    m.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: "someone-else", phase: "applied", error: null }));
    // the clock stands at the switch: within the helper's ack window however slow the machine is (past it, updater_stale is a test of its own)
    const now = jest.spyOn(Date, "now").mockReturnValue(m.job().switchingAt as number);
    try {
      await m.svc.reconcile();
    } finally {
      now.mockRestore();
    }
    expect(m.job().phase).toBe("switching");
  });

  it("updater failed => rolled back with the updater's reason", async () => {
    const m = await switching();
    m.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: m.job().jobId, phase: "failed", error: "the hub did not become healthy on the new URL; the previous URL was restored" }));
    await m.svc.reconcile();
    expect(m.job()).toMatchObject({ phase: "failed", code: "updater_failed", error: expect.stringContaining("previous URL was restored") });
    expect(m.store.has(PANEL_PENDING_KEY)).toBe(false);
    expect(m.settings.update).not.toHaveBeenCalledWith({ panelDomain: "panel.example.com" });
  });

  it("no acknowledgement in time (an updater without panel-domain support) => rolled back, with the 'update the helper' reason", async () => {
    const m = await switching();
    await new Promise((r) => setTimeout(r, 60));
    await m.svc.reconcile();
    expect(m.job()).toMatchObject({ phase: "failed", code: "updater_stale" });
    expect(m.store.has(PANEL_PENDING_KEY)).toBe(false);
  });

  it("a job the hub rolled back is pulled out of the updater's queue, so a late sidecar can never apply it", async () => {
    const m = await switching();
    expect(m.queue).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 60));
    await m.svc.reconcile();
    expect(m.job()).toMatchObject({ phase: "failed", code: "updater_stale" });
    expect(m.queue).toHaveLength(0);
  });

  it("the hub records 'switching' BEFORE the job can be popped (the updater only applies a job the hub still lists as switching)", async () => {
    const m = await switching();
    expect(JSON.parse(m.seenAtQueue[0])).toMatchObject({ phase: "switching", jobId: JSON.parse(m.queue[0]).jobId });
  });

  it("the updater's special outcomes keep their own code and the prefix is stripped from the message", async () => {
    const a = await switching();
    a.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: a.job().jobId, phase: "failed", error: "unreachable: https://panel.example.com did not answer; the previous URL was restored" }));
    await a.svc.reconcile();
    expect(a.job()).toMatchObject({ phase: "failed", code: "unreachable", error: "https://panel.example.com did not answer; the previous URL was restored" });
    const b = await switching();
    b.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: b.job().jobId, phase: "failed", error: "restore_unverified: the hub did not become healthy and the previous configuration could not be verified" }));
    await b.svc.reconcile();
    expect(b.job()).toMatchObject({ phase: "failed", code: "restore_unverified" });
  });

  it("an 'applying' updater that never finishes times out", async () => {
    const m = await switching();
    m.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: m.job().jobId, phase: "applying", error: null }));
    await new Promise((r) => setTimeout(r, 100));
    await m.svc.reconcile();
    expect(m.job()).toMatchObject({ phase: "failed", code: "updater_failed" });
  });
});

describe("PanelDomainService.remove", () => {
  const DOMAIN_ENV = { WEB_PUBLIC_URL: "https://panel.example.com", PANEL_IP_ROUTE: "0", PANEL_TLS: "1" };

  it("puts the IP route live first, then queues the switch back to http://<ip>/ (the IP the hub knows)", async () => {
    const m = make({ env: DOMAIN_ENV });
    await m.svc.remove("u1", {});
    await m.runner();
    expect(JSON.parse(m.store.get(PANEL_PENDING_KEY) as string)).toEqual({ domain: null });
    expect(m.proxy.ensureProxy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(m.queue[0])).toMatchObject({ action: "panel-domain", domain: "", publicIp: "203.0.113.9" });
    expect(m.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance.panel_domain.remove", target: "panel.example.com" }));
  });

  it("finalizing a removal clears the stored domain", async () => {
    const m = make({ env: DOMAIN_ENV });
    await m.svc.remove("u1", {});
    await m.runner();
    m.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: m.job().jobId, phase: "applied", error: null }));
    await m.svc.reconcile();
    expect(m.settings.update).toHaveBeenCalledWith({ panelDomain: null });
  });

  it("asks for the IP when the hub does not know it, and does nothing when there is no domain", async () => {
    const noIp = make({ env: DOMAIN_ENV, local: { id: "s-local", status: "ONLINE", publicIp: null } });
    await expect(noIp.svc.remove("u1", {})).rejects.toBeInstanceOf(ConflictException);
    await noIp.svc.remove("u1", { publicIp: "198.51.100.4" });
    await noIp.runner();
    expect(JSON.parse(noIp.queue[0]).publicIp).toBe("198.51.100.4");

    const ipOnly = make();
    const st = await ipOnly.svc.remove("u1", {});
    expect(st.mode).toBe("ip");
    expect(ipOnly.queue).toHaveLength(0);
  });
});

describe("PanelDomainService.status", () => {
  it("reports ip / domain / port mode from the public URL and the IP-route flag", async () => {
    expect((await make().svc.status()).mode).toBe("ip");
    const d = await make({ env: { WEB_PUBLIC_URL: "https://panel.example.com", PANEL_IP_ROUTE: undefined } }).svc.status();
    expect(d).toMatchObject({ mode: "domain", domain: "panel.example.com", localServerOnline: true });
    expect((await make({ env: { WEB_PUBLIC_URL: "http://203.0.113.9:3001", PANEL_IP_ROUTE: undefined } }).svc.status()).mode).toBe("port");
  });
  it("the view names where the panel is moving to: https://<domain> for a set, http://<ip> for a remove (never the address being left)", async () => {
    const set = make();
    await set.svc.set("u1", { domain: "panel.example.com" });
    await set.runner();
    expect((await set.svc.status()).job.targetUrl).toBe("https://panel.example.com");
    const rm = make({ env: { WEB_PUBLIC_URL: "https://panel.example.com", PANEL_IP_ROUTE: "0", PANEL_TLS: "1" } });
    await rm.svc.remove("u1", {});
    await rm.runner();
    expect((await rm.svc.status()).job.targetUrl).toBe("http://203.0.113.9");
  });
  it("is idle with no job", async () => {
    expect((await make().svc.status()).job).toMatchObject({ phase: "idle", action: null });
  });
});

describe("PanelDomainService + remote agents (the panel moves, the agents are never stranded)", () => {
  const DOMAIN_ENV = { WEB_PUBLIC_URL: "https://panel.example.com", PANEL_IP_ROUTE: "0", PANEL_TLS: "1" };

  it("setting a domain: the NEW list is pushed to the agents after the certificate is verified and BEFORE the switch is queued", async () => {
    const m = make();
    await m.svc.set("u1", { domain: "panel.example.com" });
    await m.runner();
    expect(m.endpoints.planMove).toHaveBeenCalledWith({ kind: "domain", domain: "panel.example.com" });
    expect(m.endpoints.beginMove).toHaveBeenCalledWith(expect.objectContaining({ primary: { url: "wss://primary/agent" } }));
    // proxy (new host routers + the grace routes) -> certificate verified -> agents moved -> only then the updater job
    expect(m.calls.indexOf("beginMove")).toBeGreaterThan(m.calls.indexOf("ensureProxy"));
    expect(m.calls.indexOf("enqueue")).toBeGreaterThan(m.calls.indexOf("beginMove"));
  });

  it("a certificate that never appears never touches the agents (nothing was started that needs undoing, but the grace is cleared)", async () => {
    const m = make({ certAfterPolls: Infinity });
    await m.svc.set("u1", { domain: "panel.example.com" });
    await m.runner();
    expect(m.endpoints.beginMove).not.toHaveBeenCalled();
    expect(m.endpoints.cancelMove).toHaveBeenCalled();
    expect(m.queue).toHaveLength(0);
  });

  it("removing the domain: the IP certificate is created first, then the agents get the pinned IP address", async () => {
    const m = make({ env: DOMAIN_ENV });
    await m.svc.remove("u1", {});
    await m.runner();
    expect(m.endpoints.ensureIpTls).toHaveBeenCalledWith("203.0.113.9");
    expect(m.endpoints.planMove).toHaveBeenCalledWith({ kind: "ip", ip: "203.0.113.9" });
    expect(m.calls.indexOf("ensureIpTls")).toBeLessThan(m.calls.indexOf("ensureProxy"));
    expect(m.calls.indexOf("beginMove")).toBeLessThan(m.calls.indexOf("enqueue"));
  });

  it("an agent-move failure stops the change BEFORE the switch (nothing queued) and re-points the agents back", async () => {
    const m = make();
    (m.endpoints.beginMove as jest.Mock).mockRejectedValueOnce(new Error("db down"));
    await m.svc.set("u1", { domain: "panel.example.com" });
    await m.runner();
    expect(m.queue).toHaveLength(0);
    expect(m.job().phase).toBe("failed");
    expect(m.endpoints.cancelMove).toHaveBeenCalled();
    // the agents are pointed back BEFORE the pending router is dropped
    expect(m.calls.lastIndexOf("cancelMove")).toBeLessThan(m.calls.lastIndexOf("ensureProxy"));
  });

  it("a rollback after the switch was queued also re-points the agents", async () => {
    const m = make();
    await m.svc.set("u1", { domain: "panel.example.com" });
    await m.runner();
    m.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: m.job().jobId, phase: "failed", error: "boom" }));
    await m.svc.reconcile();
    expect(m.job().phase).toBe("failed");
    expect(m.endpoints.cancelMove).toHaveBeenCalledTimes(1);
  });

  it("finalizing tells the agent endpoints the panel has switched (the grace may then end once everyone moved)", async () => {
    const m = make();
    await m.svc.set("u1", { domain: "panel.example.com" });
    await m.runner();
    m.store.set(PANEL_DOMAIN_UPDATER_KEY, JSON.stringify({ jobId: m.job().jobId, phase: "applied", error: null }));
    await m.svc.reconcile();
    expect(m.endpoints.markSwitched).toHaveBeenCalledTimes(1);
    expect(m.endpoints.cancelMove).not.toHaveBeenCalled();
  });

  it("status carries how many agents moved and which did not; the owner can stop waiting for the rest", async () => {
    const m = make();
    const agents = { primaryUrl: "wss://panel.example.com/agent", total: 3, moved: 2, pending: [{ id: "s2", name: "db-2", reason: "offline" }], expiresAt: "2026-12-01T00:00:00.000Z", switching: false };
    (m.endpoints.status as jest.Mock).mockResolvedValue(agents);
    expect((await m.svc.status()).agents).toEqual(agents);
    await m.svc.releaseAgents("u1");
    expect(m.endpoints.release).toHaveBeenCalled();
    expect(m.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "instance.panel_domain.agents_released" }));
  });

  it("a failing agent-status read never breaks the panel status", async () => {
    const m = make();
    (m.endpoints.status as jest.Mock).mockRejectedValue(new Error("db"));
    expect((await m.svc.status()).agents).toBeNull();
  });
});
