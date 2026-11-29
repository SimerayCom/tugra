import { CONTROL_ERROR_CODES, ControlError, CoolifyControl, coolifyRefOf, parseCoolifyStatus, type ControlTransportResponse, type CoolifyControlTransport } from "./coolify-control";

class FakeTransport implements CoolifyControlTransport {
  calls: Array<{ method: string; path: string; body?: Record<string, string | boolean> }> = [];
  constructor(private readonly answer: (method: string, path: string) => ControlTransportResponse) {}
  async request(method: "GET" | "POST" | "PATCH", path: string, body?: Record<string, string | boolean>): Promise<ControlTransportResponse> {
    this.calls.push({ method, path, ...(body ? { body } : {}) });
    return this.answer(method, path);
  }
}

describe("the settings an in-place takeover switches off", () => {
  it("reads git-push auto-deploy from the application's settings and switches it with the flag alone", async () => {
    const tr = new FakeTransport((m) => (m === "GET" ? { status: 200, body: { uuid: "abc", settings: { is_auto_deploy_enabled: true } } } : { status: 200, body: {} }));
    const c = new CoolifyControl(tr);
    expect(await c.autoDeploy("abc")).toBe(true);
    await c.setAutoDeploy("abc", false);
    expect(tr.calls).toEqual([{ method: "GET", path: "/applications/abc" }, { method: "PATCH", path: "/applications/abc", body: { is_auto_deploy_enabled: false } }]);
  });
  it("lists scheduled tasks and backups (uuid, a short name, enabled; nothing else) and switches each by its uuid", async () => {
    const tr = new FakeTransport((_m, p) => ({ status: 200, body: p.endsWith("/scheduled-tasks") ? [{ uuid: "t1", name: "report", command: "php artisan secret:thing", enabled: true }, { uuid: "../x", name: "bad", enabled: true }] : p.endsWith("/backups") ? [{ uuid: "b1", frequency: "0 3 * * *", enabled: 1, s3_storage_uuid: "s" }] : {} }));
    const c = new CoolifyControl(tr);
    expect(await c.scheduledTasks("application", "abc")).toEqual([{ uuid: "t1", name: "report", enabled: true }]);
    expect(await c.databaseBackups("pg1")).toEqual([{ uuid: "b1", name: "0 3 * * *", enabled: true }]);
    await c.setScheduledTask("service", "svc1", "t1", false);
    await c.setDatabaseBackup("pg1", "b1", true);
    expect(tr.calls.slice(-2)).toEqual([
      { method: "PATCH", path: "/services/svc1/scheduled-tasks/t1", body: { enabled: false } },
      { method: "PATCH", path: "/databases/pg1/backups/b1", body: { enabled: true } },
    ]);
    await expect(c.setScheduledTask("application", "abc", "../x", false)).rejects.toMatchObject({ code: "rejected" });
  });
  it("a token without write ability is `forbidden`; a Coolify without the endpoint is `not-found`", async () => {
    const c403 = new CoolifyControl(new FakeTransport(() => ({ status: 403, body: { message: "secret detail" } })));
    await expect(c403.setAutoDeploy("abc", false)).rejects.toMatchObject({ code: "forbidden", message: "forbidden" });
    const c404 = new CoolifyControl(new FakeTransport(() => ({ status: 404, body: null })));
    await expect(c404.scheduledTasks("application", "abc")).rejects.toMatchObject({ code: "not-found" });
  });
});

describe("R28: an application's auto-deploy", () => {
  it("is read from its settings and switched with a PATCH", async () => {
    const t = new FakeTransport((m) => ({ status: 200, body: m === "GET" ? { status: "running", settings: { is_auto_deploy_enabled: true } } : {} }));
    const c = new CoolifyControl(t);
    expect(await c.autoDeploy("abc")).toBe(true);
    await c.setAutoDeploy("abc", false);
    expect(t.calls).toEqual([{ method: "GET", path: "/applications/abc" }, { method: "PATCH", path: "/applications/abc", body: { is_auto_deploy_enabled: false } }]);
    expect(await new CoolifyControl(new FakeTransport(() => ({ status: 200, body: { status: "running" } }))).autoDeploy("abc")).toBeNull();
    await expect(new CoolifyControl(new FakeTransport(() => ({ status: 403, body: null }))).setAutoDeploy("abc", false)).rejects.toMatchObject({ code: "forbidden" });
  });
});

describe("R39: the commit an application runs, and its restart at that commit", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  it("reads the last finished deployment's commit", async () => {
    const t = new FakeTransport(() => ({ status: 200, body: [{ status: "failed", commit: "f".repeat(40), created_at: "2026-11-02" }, { status: "finished", commit: SHA, created_at: "2026-11-01" }] }));
    expect(await new CoolifyControl(t).runningCommit("abc")).toBe(SHA);
    expect(t.calls).toEqual([{ method: "GET", path: "/deployments/applications/abc?skip=0&take=20" }]);
  });
  it("starts the application at the commit through Coolify's rollback, and says not-found when the call does not exist", async () => {
    const ok = new FakeTransport(() => ({ status: 200, body: { message: "queued" } }));
    await new CoolifyControl(ok).rollback("abc", SHA);
    expect(ok.calls).toEqual([{ method: "POST", path: "/applications/abc/rollback", body: { commit: SHA } }]);
    for (const status of [404, 405]) {
      await expect(new CoolifyControl(new FakeTransport(() => ({ status, body: null }))).rollback("abc", SHA)).rejects.toMatchObject({ code: "not-found" });
    }
    await expect(new CoolifyControl(ok).rollback("abc", "main; rm -rf /")).rejects.toMatchObject({ code: "rejected" });
    await expect(new CoolifyControl(ok).rollback("../x", SHA)).rejects.toMatchObject({ code: "rejected" });
  });
});

describe("coolifyRefOf", () => {
  it("maps the importer itemRefs to a Coolify kind + uuid", () => {
    expect(coolifyRefOf("app:srv1:abc123")).toEqual({ kind: "application", uuid: "abc123" });
    expect(coolifyRefOf("service:_:s-9")).toEqual({ kind: "service", uuid: "s-9" });
    expect(coolifyRefOf("database:srv1:db_1")).toEqual({ kind: "database", uuid: "db_1" });
  });
  it("refuses anything that is not a plain three-part ref with a safe uuid", () => {
    for (const bad of ["app:srv1", "volume:srv1:abc:data", "app:srv1:../x", "app:srv1:a b", "app:srv1:", "app:srv1:-x", "x"]) {
      expect(coolifyRefOf(bad)).toBeNull();
    }
  });
});

describe("parseCoolifyStatus", () => {
  it.each([
    ["running:healthy", "running"],
    ["running:unhealthy", "running"],
    ["Running", "running"],
    ["exited:unhealthy", "stopped"],
    ["stopped", "stopped"],
    ["degraded:unhealthy", "unknown"],
    ["restarting", "unknown"],
    ["", "unknown"],
    [null, "unknown"],
    [42, "unknown"],
  ])("%p -> %s", (raw, want) => {
    expect(parseCoolifyStatus(raw)).toBe(want);
  });
});

describe("CoolifyControl", () => {
  it("reads the state from GET /<collection>/<uuid>", async () => {
    const t = new FakeTransport(() => ({ status: 200, body: { status: "running:healthy", name: "x" } }));
    await expect(new CoolifyControl(t).state("application", "abc")).resolves.toBe("running");
    expect(t.calls).toEqual([{ method: "GET", path: "/applications/abc" }]);
    const t2 = new FakeTransport(() => ({ status: 200, body: { status: "exited" } }));
    await expect(new CoolifyControl(t2).state("database", "d1")).resolves.toBe("stopped");
    expect(t2.calls[0].path).toBe("/databases/d1");
    const t3 = new FakeTransport(() => ({ status: 200, body: { status: "degraded" } }));
    await expect(new CoolifyControl(t3).state("service", "s1")).resolves.toBe("unknown");
  });

  it("an unparseable state answer is a bad-response, never a guess", async () => {
    const t = new FakeTransport(() => ({ status: 200, body: null }));
    await expect(new CoolifyControl(t).state("application", "abc")).rejects.toMatchObject({ code: "bad-response" });
  });

  it("start tries POST; a stop sends docker_cleanup=false so Coolify does not prune the source host", async () => {
    const post = new FakeTransport(() => ({ status: 200, body: { message: "ok" } }));
    await new CoolifyControl(post).stop("application", "abc");
    await new CoolifyControl(post).stop("database", "d1");
    await new CoolifyControl(post).start("service", "s1");
    expect(post.calls).toEqual([
      { method: "POST", path: "/applications/abc/stop?docker_cleanup=false" },
      { method: "POST", path: "/databases/d1/stop?docker_cleanup=false" },
      { method: "POST", path: "/services/s1/start" },
    ]);
  });

  it("retries as GET on a 405 (an older Coolify exposes start/stop as GET only)", async () => {
    const getOnly = new FakeTransport((m) => (m === "POST" ? { status: 405, body: null } : { status: 200, body: { message: "ok" } }));
    await new CoolifyControl(getOnly).start("service", "s1");
    expect(getOnly.calls).toEqual([
      { method: "POST", path: "/services/s1/start" },
      { method: "GET", path: "/services/s1/start" },
    ]);
  });

  it("retries as GET on a POST 404 too: an older Coolify's catch-all route answers a wrong-verb POST with 404 Not found", async () => {
    const catchAll = new FakeTransport((m) => (m === "POST" ? { status: 404, body: { message: "Not found." } } : { status: 200, body: { message: "ok" } }));
    await new CoolifyControl(catchAll).stop("application", "abc");
    await new CoolifyControl(catchAll).start("database", "d1");
    expect(catchAll.calls.map((c) => c.method)).toEqual(["POST", "GET", "POST", "GET"]);
  });

  it("POST 404 + GET 405 (4.7.5 answers every GET start/stop with 405) or GET 404 is a resource that does not exist: not-found, never success", async () => {
    const t = new FakeTransport((m) => (m === "POST" ? { status: 404, body: { message: "Resource not found." } } : { status: 405, body: null }));
    await expect(new CoolifyControl(t).stop("application", "gone")).rejects.toMatchObject({ code: "not-found" });
    await expect(new CoolifyControl(t).start("database", "gone")).rejects.toMatchObject({ code: "not-found" });
    const both404 = new FakeTransport(() => ({ status: 404, body: null }));
    await expect(new CoolifyControl(both404).stop("service", "gone")).rejects.toMatchObject({ code: "not-found" });
  });

  it("POST 405 + GET 405 is a rejection (the verb is not supported at all), not a not-found", async () => {
    const t = new FakeTransport(() => ({ status: 405, body: null }));
    await expect(new CoolifyControl(t).stop("application", "abc")).rejects.toMatchObject({ code: "rejected" });
  });

  it("the GET fallback honours the idempotent 400 and the retryable 429", async () => {
    const t = new FakeTransport((m) => (m === "POST" ? { status: 404, body: null } : { status: 400, body: { message: "Service is already running." } }));
    await expect(new CoolifyControl(t).start("service", "s1")).resolves.toBeUndefined();
    const limited = new FakeTransport((m) => (m === "POST" ? { status: 405, body: null } : { status: 429, body: null }));
    await expect(new CoolifyControl(limited).start("service", "s1")).rejects.toMatchObject({ code: "rate-limited" });
  });

  it("is idempotent on 4.7.5: 400 already stopped / already running is the wanted state", async () => {
    const stopped = new FakeTransport(() => ({ status: 400, body: { message: "Database is already stopped." } }));
    await expect(new CoolifyControl(stopped).stop("database", "d1")).resolves.toBeUndefined();
    const svcStopped = new FakeTransport(() => ({ status: 400, body: { message: "Service is already stopped." } }));
    await expect(new CoolifyControl(svcStopped).stop("service", "s1")).resolves.toBeUndefined();
    const running = new FakeTransport(() => ({ status: 400, body: { message: "Database is already running." } }));
    await expect(new CoolifyControl(running).start("database", "d1")).resolves.toBeUndefined();
    const svcRunning = new FakeTransport(() => ({ status: 400, body: { message: "Service is already running." } }));
    await expect(new CoolifyControl(svcRunning).start("service", "s1")).resolves.toBeUndefined();
    expect(running.calls).toHaveLength(1);
  });

  it("a 400 that is not the already-in-state answer is still rejected, and the wrong direction is not success", async () => {
    const other = new FakeTransport(() => ({ status: 400, body: { message: "Public port already used by another database." } }));
    await expect(new CoolifyControl(other).stop("database", "d1")).rejects.toMatchObject({ code: "rejected" });
    const wrongWay = new FakeTransport(() => ({ status: 400, body: { message: "Database is already running." } }));
    await expect(new CoolifyControl(wrongWay).stop("database", "d1")).rejects.toMatchObject({ code: "rejected" });
    const noBody = new FakeTransport(() => ({ status: 400, body: null }));
    await expect(new CoolifyControl(noBody).start("service", "s1")).rejects.toMatchObject({ code: "rejected" });
  });

  it("a 429 is the retryable rate-limited code, not a generic rejection", async () => {
    const t = new FakeTransport(() => ({ status: 429, body: { message: "Too Many Attempts." } }));
    await expect(new CoolifyControl(t).stop("application", "abc")).rejects.toMatchObject({ code: "rate-limited" });
    await expect(new CoolifyControl(t).state("application", "abc")).rejects.toMatchObject({ code: "rate-limited" });
    expect(CONTROL_ERROR_CODES).toContain("rate-limited");
  });

  it("does not retry a 403/401/5xx with the other verb", async () => {
    for (const [status, code] of [[403, "forbidden"], [401, "unauthorized"], [500, "unreachable"], [422, "rejected"]] as const) {
      const t = new FakeTransport(() => ({ status, body: null }));
      await expect(new CoolifyControl(t).stop("application", "abc")).rejects.toMatchObject({ code });
      expect(t.calls).toHaveLength(1);
    }
  });

  it("rejects an unsafe uuid before any request is made", async () => {
    const t = new FakeTransport(() => ({ status: 200, body: {} }));
    const c = new CoolifyControl(t);
    await expect(c.stop("application", "../../servers")).rejects.toBeInstanceOf(ControlError);
    await expect(c.state("application", "a/b")).rejects.toBeInstanceOf(ControlError);
    expect(t.calls).toHaveLength(0);
  });

  it("errors never carry remote text: the message is the fixed code", async () => {
    const t = new FakeTransport(() => ({ status: 403, body: { message: "token abc123secret may not stop" } }));
    const err = (await new CoolifyControl(t).stop("application", "abc").then(() => null, (e: unknown) => e)) as ControlError;
    expect(err.message).toBe("forbidden");
    expect(JSON.stringify(err)).not.toContain("abc123secret");
  });

  it("the real client refuses a loopback/metadata base URL up front (SSRF guard)", () => {
    expect(() => CoolifyControl.http("http://127.0.0.1:8000", "t")).toThrow();
    expect(() => CoolifyControl.http("http://169.254.169.254", "t")).toThrow();
    expect(() => CoolifyControl.http("ftp://coolify.example.com", "t")).toThrow();
    expect(() => CoolifyControl.http("https://user:pw@coolify.example.com", "t")).toThrow();
    expect(() => CoolifyControl.http("https://coolify.example.com", "t")).not.toThrow();
  });
});
