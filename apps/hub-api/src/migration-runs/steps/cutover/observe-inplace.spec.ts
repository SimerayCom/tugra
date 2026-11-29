import { StepFailure } from "../../core/run-contract";
import type { RunTakeoverState } from "../../../coolify-inplace/inplace-run";
import { makeCtx, makeRun } from "../data/testing/fakes";
import { ObserveHandler, type ObserveObs } from "./observe.handler";
import type { CutoverService } from "../../../cutover/cutover.service";
import type { CutoverWorld } from "./cutover-world.service";

const HOSTS = ["app.example.com", "crm.example.com", "web.example.com", "api.example.com"];
const item = (host: string, skipped = false) => ({ itemRef: `app:s:${host}`, name: host, skipped, buildMode: "reuse-image", domains: [{ host, tempCheck: "ok", finalCheck: "ok", cert: "ready" }] });
const takeover = (hosts: string[], skippedHost?: string): RunTakeoverState => ({ id: "tk1", status: "VERIFIED", failureCode: null, items: hosts.map((h) => item(h, h === skippedHost)), gate: { ok: true }, pending: 0, certWorkLeft: false, verified: true, proxy: {} as never, bindBefore: "public" }) as unknown as RunTakeoverState;

const STARTED = new Date("2026-11-28T10:00:00.000Z");
const NOW = new Date("2026-11-28T10:05:00.000Z");

/** What the public address answers per host: a status and whether it is Traefik's own 404 (no router for the host). */
function build(answers: Record<string, { status: number; traefik404?: boolean }>, state: RunTakeoverState | null = takeover(HOSTS)) {
  const port = { runState: jest.fn(async () => state) };
  const net = {
    sslAt: jest.fn(async () => ({ ok: true, issuer: "R3", subjectCN: "x", sans: [], validTo: null, daysRemaining: 80 })),
    httpAt: jest.fn(async (_ip: string, h: string) => ({ status: answers[h]?.status ?? 200, traefik404: answers[h]?.traefik404 ?? false, location: null })),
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
  const run = { ...makeRun({ topology: "swap-proxy", mode: "takeover" }), inPlace: true };
  const harness = () => makeCtx({ key: "OBSERVE", run, steps: { CUTOVER: { status: "PASSED" }, OBSERVE: { compensation: { observeStartedAt: STARTED.toISOString() } } }, now: NOW });
  return { h, port, net, world, harness };
}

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
});
