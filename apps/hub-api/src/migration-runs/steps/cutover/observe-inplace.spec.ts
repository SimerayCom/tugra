import { StepFailure } from "../../core/run-contract";
import type { RunTakeoverState } from "../../../coolify-inplace/inplace-run";
import { makeCtx, makeRun } from "../data/testing/fakes";
import { ObserveHandler, type ObserveObs } from "./observe.handler";
import type { CutoverService } from "../../../cutover/cutover.service";
import type { CutoverWorld } from "./cutover-world.service";

const HOSTS = ["app.example.com", "crm.example.com", "web.example.com", "api.example.com"];
const item = (host: string, skipped = false, path?: string) => ({ itemRef: `app:s:${host}`, name: host, skipped, buildMode: "reuse-image", domains: [{ host, ...(path ? { path } : {}), tempCheck: "ok", finalCheck: "ok", cert: "ready" }] });
const takeover = (hosts: string[], skippedHost?: string, paths: Record<string, string> = {}): RunTakeoverState => ({ id: "tk1", status: "VERIFIED", failureCode: null, items: hosts.map((h) => item(h, h === skippedHost, paths[h])), gate: { ok: true }, pending: 0, certWorkLeft: false, verified: true, proxy: {} as never, bindBefore: "public" }) as unknown as RunTakeoverState;

const STARTED = new Date("2026-11-28T10:00:00.000Z");
const NOW = new Date("2026-11-28T10:05:00.000Z");

/** What the public address answers per host: a status and whether it is Traefik's own 404 (no router for the host). */
function build(answers: Record<string, { status: number; traefik404?: boolean }>, state: RunTakeoverState | null = takeover(HOSTS), sourceBaseline: unknown = null) {
  const port = { runState: jest.fn(async () => state) };
  const net = {
    sslAt: jest.fn(async () => ({ ok: true, issuer: "R3", subjectCN: "x", sans: [], validTo: null, daysRemaining: 80 })),
    httpAt: jest.fn(async (_ip: string, h: string, _o?: { tls: boolean; path?: string }) => ({ status: answers[h]?.status ?? 200, traefik404: answers[h]?.traefik404 ?? false, location: null })),
  };
  const world = {
    opContainerNames: jest.fn(async () => []),
    opApps: jest.fn(async () => []),
    crashEventsSince: jest.fn(async () => 0),
    getSwap: jest.fn(async () => ({ state: "LIVE", liveAt: STARTED })),
    serverFacts: jest.fn(async () => ({ id: "srv-target", name: "edge", teamId: "t1", publicIp: "203.0.113.10", proxyBind: "public" })),
  };
  const cutover = { view: jest.fn(async () => ({ entries: [] })) };
  const h = new ObserveHandler({ register: jest.fn() } as never, cutover as unknown as CutoverService, world as unknown as CutoverWorld, net as never, undefined, port as never);
  const run = { ...makeRun({ topology: "swap-proxy", mode: "takeover" }), inPlace: true, sourceBaseline } as ReturnType<typeof makeRun>;
  const harness = () => makeCtx({ key: "OBSERVE", run, steps: { CUTOVER: { status: "PASSED" }, OBSERVE: { compensation: { observeStartedAt: STARTED.toISOString() } } }, now: NOW });
  return { h, port, net, world, harness };
}

const baseline = (ref: string, health: "healthy" | "unhealthy") => ({ capturedAt: STARTED.toISOString(), entries: [{ kind: "app", serverRef: "s", ref, health, restartCount: 0 }] });

describe("OBSERVE of an in-place run", () => {
  it("probes the takeover's active hosts (an in-place run has no cutover rows) and passes when all answer", async () => {
    const t = build({});
    const { ctx } = t.harness();
    const obs = await t.h.observe(ctx);
    expect(Object.keys(obs.swapVerify ?? {}).sort()).toEqual([...HOSTS].sort());
    expect(t.port.runState).toHaveBeenCalledWith("user1", ctx.run.id);
    await expect(t.h.act(ctx, obs)).resolves.toMatchObject({ outcome: "wait" });
    expect(t.h.postGate(ctx, obs).checks.find((c) => c.id === "observe.hosts")?.status).toBe("pass");
  });

  it("four active hosts, one answering 502, fail the step with that host named (retryable)", async () => {
    const t = build({ "crm.example.com": { status: 502 } });
    const { ctx } = t.harness();
    const obs = await t.h.observe(ctx);
    await expect(t.h.act(ctx, obs)).rejects.toMatchObject({ code: "observe.host-unhealthy", retryable: true, params: { hosts: ["crm.example.com"] } });
    await expect(t.h.act(ctx, obs)).rejects.toBeInstanceOf(StepFailure);
    expect(t.h.postGate(ctx, obs).checks.find((c) => c.id === "observe.hosts")?.status).toBe("fail");
  });

  it("the DeclareAll case: every probe answers, but the API's users get 5xx because it cannot reach its database: fails with the host named", async () => {
    const t = build({});
    (t.world as Record<string, unknown>).proxyAnswersSince = jest.fn(async (_s: string, hosts: readonly string[]) => (hosts.includes("api.example.com") ? [{ host: "api.example.com", requests: 300, s5xx: 290 }, { host: "app.example.com", requests: 300, s5xx: 2 }] : []));
    const { ctx } = t.harness();
    const obs = await t.h.observe(ctx);
    expect(obs.erroring).toEqual(["api.example.com"]);
    await expect(t.h.act(ctx, obs)).rejects.toMatchObject({ code: "observe.app-errors", retryable: true, params: { hosts: ["api.example.com"] } });
    expect(t.h.postGate(ctx, obs).checks.find((c) => c.id === "observe.app-errors")?.status).toBe("fail");
  });

  it("answers that cannot be read are no verdict: the window goes on", async () => {
    const t = build({});
    (t.world as Record<string, unknown>).proxyAnswersSince = jest.fn(async () => {
      throw new Error("db down");
    });
    const { ctx } = t.harness();
    const obs = await t.h.observe(ctx);
    expect(obs.erroring).toBeNull();
    await expect(t.h.act(ctx, obs)).resolves.toMatchObject({ outcome: "wait" });
  });

  it("a Traefik 404 (no router for the host) fails, an app's own 404 passes", async () => {
    const t = build({ "web.example.com": { status: 404, traefik404: true }, "api.example.com": { status: 404, traefik404: false } });
    const { ctx } = t.harness();
    await expect(t.h.act(ctx, await t.h.observe(ctx))).rejects.toMatchObject({ code: "observe.host-unhealthy", params: { hosts: ["web.example.com"] } });
  });

  it("a host of a skipped app is not watched", async () => {
    const t = build({ "web.example.com": { status: 502 } }, takeover(HOSTS, "web.example.com"));
    const { ctx } = t.harness();
    const obs = await t.h.observe(ctx);
    expect(Object.keys(obs.swapVerify ?? {})).not.toContain("web.example.com");
    await expect(t.h.act(ctx, obs)).resolves.toMatchObject({ outcome: "wait" });
  });

  it("the window is not open yet: nothing is probed on the first look", async () => {
    const t = build({});
    const { ctx } = makeCtx({ key: "OBSERVE", run: t.harness().ctx.run, steps: { CUTOVER: { status: "PASSED" } }, now: NOW });
    const obs: ObserveObs = await t.h.observe(ctx);
    expect(obs.swapVerify).toBeNull();
  });

  it("a domain routed at a path is probed at that path, the others at the health path", async () => {
    const t = build({}, takeover(HOSTS, undefined, { "api.example.com": "/v1" }));
    const { ctx } = t.harness();
    await t.h.observe(ctx);
    const pathOf = (h: string) => t.net.httpAt.mock.calls.find((c) => c[1] === h)?.[2]?.path;
    expect(pathOf("api.example.com")).toBe("/v1");
    expect(pathOf("app.example.com")).toBe("/");
  });

  it("a host whose app was already unhealthy at the source is excused (a warning), a host that was healthy there still fails", async () => {
    const t = build({ "crm.example.com": { status: 502 } }, takeover(HOSTS), baseline("crm.example.com", "unhealthy"));
    const { ctx } = t.harness();
    const obs = await t.h.observe(ctx);
    await expect(t.h.act(ctx, obs)).resolves.toMatchObject({ outcome: "wait" });
    expect(obs.excused).toEqual(["crm.example.com"]);
    const t2 = build({ "crm.example.com": { status: 502 } }, takeover(HOSTS), baseline("crm.example.com", "healthy"));
    const c2 = t2.harness().ctx;
    await expect(t2.h.act(c2, await t2.h.observe(c2))).rejects.toMatchObject({ code: "observe.host-unhealthy" });
  });
});
