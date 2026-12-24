import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, UnprocessableEntityException } from "@nestjs/common";
import { Role } from "@prisma/client";
import { CoolifyInPlaceService, DB_FINGERPRINT_T, phaseOf } from "./coolify-inplace.service";
import { RunLeaseLostError } from "../migration-runs/core/run-contract";
import { hasOpenCertOrder } from "./source-note";
import { ownRemovals } from "./inplace-guard.testing";
import { Box, FakeCoolifyApi, H, PROXY_ID, type BoxApp, type BoxDb } from "./inplace-box";
import { PlanSchema } from "./dto";
import type { TakeoverItemView } from "@tugra/shared";

const ACTOR = "u1";

const web: BoxApp = { appId: "appweb", itemRef: "app:s1:webuuid", name: "web", host: "web.example.com", ctrId: H("a"), ctrName: "webuuid-20261125T101010", image: "webuuid:aaa111" };
const data: BoxApp = {
  appId: "appdb",
  itemRef: "app:s1:dbuuid",
  name: "api",
  host: "api.example.com",
  ctrId: H("b"),
  ctrName: "dbuuid-20261125T101010",
  image: "dbuuid:bbb222",
  mounts: [{ type: "volume", source: "dbuuid-data", dest: "/data", rw: true }],
  volumes: [{ name: "data", path: "/data" }],
};

function build(o: { role?: Role | null; apps?: BoxApp[]; dbs?: BoxDb[] } = {}) {
  const box = new Box();
  for (const a of o.apps ?? [web, data]) box.add(a);
  for (const d of o.dbs ?? []) box.addDb(d);
  const rows = new Map<string, Record<string, unknown>>();
  let n = 0;
  const prisma = {
    coolifyTakeover: {
      create: jest.fn(async ({ data: d }: { data: Record<string, unknown> }) => {
        const id = `tk${(n += 1)}`;
        const r = { id, createdAt: new Date("2026-11-26T10:00:00Z"), finishedAt: null, failureCode: null, tempPort: null, sessionId: null, runId: null, ...d };
        rows.set(id, JSON.parse(JSON.stringify(r)));
        return { ...rows.get(id), createdAt: r.createdAt } as never;
      }),
      update: jest.fn(async ({ where, data: d }: { where: { id: string }; data: Record<string, unknown> }) => {
        const r = rows.get(where.id)!;
        Object.assign(r, JSON.parse(JSON.stringify(d)));
        if (d.finishedAt instanceof Date) r.finishedAt = d.finishedAt;
        return r;
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => {
        const r = rows.get(where.id);
        return r ? { ...r, createdAt: new Date("2026-11-26T10:00:00Z"), finishedAt: r.finishedAt ? new Date(r.finishedAt as never) : null } : null;
      }),
      findFirst: jest.fn(async ({ where }: { where: { runId: string } }) => {
        const r = [...rows.values()].filter((x) => x.runId === where.runId).pop();
        return r ? { ...r, createdAt: new Date("2026-11-26T10:00:00Z"), finishedAt: r.finishedAt ? new Date(r.finishedAt as never) : null } : null;
      }),
      findMany: jest.fn(async (q?: { where?: { teamId?: string; id?: { not: string }; status?: string | { in: string[] }; giveBackAvailable?: boolean } }) =>
        [...rows.values()]
          .filter((r) => {
            if (q?.where?.id && r.id === q.where.id.not) return false;
            if (q?.where?.teamId && r.teamId !== q.where.teamId) return false;
            const st = q?.where?.status;
            if (st !== undefined && !(typeof st === "string" ? r.status === st : st.in.includes(r.status as string))) return false;
            return q?.where?.giveBackAvailable === undefined || r.giveBackAvailable === q.where.giveBackAvailable;
          })
          .map((r) => ({ ...r, createdAt: new Date("2026-11-26T10:00:00Z"), finishedAt: null })),
      ),
      updateMany: jest.fn(async ({ where, data: d }: { where: { id: string; status: string }; data: Record<string, unknown> }) => {
        const r = rows.get(where.id);
        if (!r || r.status !== where.status) return { count: 0 };
        Object.assign(r, d);
        return { count: 1 };
      }),
      deleteMany: jest.fn(async ({ where }: { where: { serverId: string; status: string; runId: null } }) => {
        const hit = [...rows.values()].filter((r) => r.serverId === where.serverId && r.status === where.status && (r.runId ?? null) === where.runId);
        for (const r of hit) rows.delete(r.id as string);
        return { count: hit.length };
      }),
    },
  };
  const access = { teamRole: jest.fn(async (..._a: unknown[]) => (o.role === undefined ? Role.OWNER : o.role)) };
  const audit = { log: jest.fn(async (..._a: unknown[]) => undefined) };
  const svc = new CoolifyInPlaceService(prisma as never, access as never, audit as never, box);
  return { svc, box, prisma, access, audit, rows };
}

const plan = (t: ReturnType<typeof build>, rebuild: string[] = []) => t.svc.plan(ACTOR, PlanSchema.parse({ serverId: "srv1", opId: "op1", rebuild }));
/** A takeover that carries a guided run ("run1"), swapped: the way CUTOVER of an in-place run drives it. */
const swapRun = async (t: ReturnType<typeof build>) => {
  await t.svc.runPrepare(ACTOR, { runId: "run1", serverId: "srv1", opId: "op1" });
  await t.svc.runSwap(ACTOR, "run1");
  return (await t.svc.runView(ACTOR, "run1")).id;
};
/** `n` plain apps on their own hostnames (the apps of a large fleet). */
const fleetApps = (n: number, from = 0): BoxApp[] => Array.from({ length: n }, (_, k) => ({ appId: `appf${from + k}`, itemRef: `app:s1:f${from + k}uuid`, name: `f${from + k}`, host: `f${from + k}.example.com`, ctrId: (from + k + 1).toString(16).padStart(4, "0").repeat(16), ctrName: `f${from + k}uuid-20261125T101010`, image: `f${from + k}uuid:aaa111` }));
/** What the guided run reads of the takeover (the gate and whether it counts as verified). */
const runState = async (t: ReturnType<typeof build>, id: string) => {
  const x = t.svc as unknown as { rowOf(id: string): Promise<unknown>; stateOf(r: unknown): { gate: { ok: boolean; code?: string; host?: string }; verified: boolean; failureCode: string | null } };
  return x.stateOf(await x.rowOf(id));
};
const swapOk = async (t: ReturnType<typeof build>) => {
  const p = await plan(t);
  await t.svc.test(ACTOR, p.id);
  return t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
};

describe("plan", () => {
  it("reads what Coolify runs and maps each app: the one without writable data runs alongside, the one with a volume is exclusive", async () => {
    const t = build();
    const v = await plan(t);
    expect(v.status).toBe("PLANNED");
    expect(v.giveBackAvailable).toBe(true);
    expect(v.tempPort).toBeNull();
    expect(v.items.map((i) => [i.itemRef, i.buildMode, i.exclusive ?? false, i.skipped ?? false])).toEqual([
      ["app:s1:webuuid", "reuse-image", false, false],
      ["app:s1:dbuuid", "reuse-image", true, false],
    ]);
    // plan only reads: no state-changing command reached the box
    expect(t.box.events).toEqual([]);
    expect(t.box.tugraProxy.state).toBe("absent");
  });
  it("planning again replaces a takeover that was only planned (nothing was changed), so the owner can change the rebuild choice; a tested one is never replaced", async () => {
    const t = build();
    const first = await plan(t);
    const second = await plan(t, ["app:s1:webuuid"]);
    expect(second.id).not.toBe(first.id);
    expect(t.rows.size).toBe(1);
    expect(second.items.find((i) => i.itemRef === "app:s1:webuuid")?.buildMode).toBe("rebuild-verify");
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.replan", meta: { replaced: 1 } }));
    await t.svc.test(ACTOR, second.id);
    // now the box has been touched: planning again never deletes that takeover (the live server stays held by it)
    await plan(t);
    expect(t.rows.has(second.id)).toBe(true);
  });
  it("is owner-only and a non-member cannot tell it exists", async () => {
    await expect(plan(build({ role: Role.ADMIN }))).rejects.toBeInstanceOf(ForbiddenException);
    await expect(plan(build({ role: null }))).rejects.toBeInstanceOf(NotFoundException);
  });
  it("after the server went to another team, the old team cannot act on it and the new one does not see the old takeover", async () => {
    const t = build();
    const v = await plan(t);
    t.rows.get(v.id)!.teamId = "team-old"; // the row stays with the team that made it
    expect(await t.svc.list(ACTOR, "srv1")).toEqual([]);
    await expect(t.svc.test(ACTOR, v.id)).rejects.toBeInstanceOf(NotFoundException);
    t.rows.get(v.id)!.runId = "run-old";
    const looked = jest.spyOn(t.svc as unknown as { sourceRedeployed(serverId: string): Promise<boolean> }, "sourceRedeployed");
    await expect(t.svc.runPrepare(ACTOR, { runId: "run-old", serverId: "srv1", opId: "op1" })).rejects.toBeInstanceOf(NotFoundException);
    expect(looked).not.toHaveBeenCalled(); // not even a look at the containers
  });
  it("refuses an offline agent, a missing deploy capability and a busy server", async () => {
    const a = build();
    a.box.status = "OFFLINE";
    await expect(plan(a)).rejects.toMatchObject({ response: { code: "takeover_server_offline" } });
    const b = build();
    b.box.capabilities = [];
    await expect(plan(b)).rejects.toMatchObject({ response: { code: "takeover_capability" } });
    const c = build();
    c.box.busy = true;
    await expect(plan(c)).rejects.toBeInstanceOf(ConflictException);
  });
  it("refuses the box the Coolify control plane runs on, and a proxy that is not running", async () => {
    const a = build();
    a.box.controlPlane = "ghcr.io/coollabsio/coolify:4.7.8";
    await expect(plan(a)).rejects.toMatchObject({ response: { code: "takeover_control_plane" } });
    const b = build();
    b.box.coolifyProxy.running = false;
    await expect(plan(b)).rejects.toMatchObject({ response: { code: "takeover_proxy_not_running" } });
  });
  it("refuses to start when Tugra's proxy already runs on a real bind (restarting it dark would drop the apps it serves), and when that cannot be told", async () => {
    const a = build();
    a.box.tugraProxy = { state: "running", published: false };
    a.box.bind = "loopback";
    await expect(plan(a)).rejects.toMatchObject({ response: { code: "takeover_tugra_proxy_in_use" } });
    const b = build();
    b.box.proxyStatus = async () => {
      throw new Error("agent timeout");
    };
    await expect(plan(b)).rejects.toMatchObject({ response: { code: "takeover_tugra_proxy_in_use" } });
    const c = build();
    c.box.tugraProxy = { state: "running", published: false };
    c.box.bind = "none"; // already dark: nothing to drop
    await expect(plan(c)).resolves.toMatchObject({ status: "PLANNED" });
    const d = build();
    d.box.tugraProxy = { state: "exited", published: false }; // stopped: nothing is served by it
    await expect(plan(d)).resolves.toMatchObject({ status: "PLANNED" });
  });
  it("refuses to start while an app on the server is locked to Cloudflare (the dark proxy would refuse every visitor), even with the proxy stopped", async () => {
    const e = build();
    e.box.tugraProxy = { state: "exited", published: false };
    e.box.lockedApps = ["shop"];
    await expect(plan(e)).rejects.toMatchObject({ response: { code: "takeover_tugra_proxy_in_use" } });
    await expect(e.svc.startRefusal(ACTOR, "srv1")).resolves.toBe("takeover_tugra_proxy_in_use");
    const f = build();
    f.box.tugraProxy = { state: "exited", published: false };
    f.box.lockedAppNames = async () => {
      throw new Error("db down");
    };
    await expect(plan(f)).rejects.toMatchObject({ response: { code: "takeover_tugra_proxy_in_use" } });
  });
  it("an unknown op, an empty op and an unknown rebuild item are refused", async () => {
    const t = build();
    await expect(t.svc.plan(ACTOR, PlanSchema.parse({ serverId: "srv1", opId: "nope" }))).rejects.toBeInstanceOf(NotFoundException);
    await expect(plan(t, ["app:s1:ghost"])).rejects.toMatchObject({ response: { code: "takeover_unknown_item" } });
    await expect(t.svc.plan(ACTOR, PlanSchema.parse({ serverId: "ghost", opId: "op1" }))).rejects.toBeInstanceOf(NotFoundException);
  });
  it("keeps an app it cannot take over, skipped, with the reasons", async () => {
    const t = build({ apps: [web, { ...data, volumes: [] }, { ...web, appId: "appgone", itemRef: "app:s1:gone", ctrId: H("c"), ctrName: "gone-20261125T101010", host: "gone.example.com", image: "gone:1", ctrRunning: false }] });
    const v = await plan(t);
    const byRef = Object.fromEntries(v.items.map((i) => [i.itemRef, i]));
    expect(byRef["app:s1:dbuuid"]).toMatchObject({ skipped: true, issues: ["volume_unmapped"] });
    expect(byRef["app:s1:gone"]).toMatchObject({ skipped: true, issues: ["container_absent"] });
    expect(byRef["app:s1:webuuid"].skipped).toBeUndefined();
  });
  it("a host folder Coolify's container writes (same machine) is taken where it is: same path, writable, the empty volume dropped", async () => {
    const pixr: BoxApp = { ...web, appId: "apppixr", itemRef: "app:s1:pixruuid", ctrId: H("e"), ctrName: "pixruuid-20261125T101010", host: "crm.example.com", image: "pixr:1", mounts: [{ type: "bind", source: "/pixr-crm-uploads", dest: "/var/www/html/public/uploads", rw: true }], volumes: [{ name: "var-www-html-public-uploads", path: "/var/www/html/public/uploads" }] };
    const t = build({ apps: [pixr] });
    const v = await plan(t);
    expect(v.items[0]).toMatchObject({ itemRef: "app:s1:pixruuid", exclusive: true });
    expect(v.items[0].skipped).toBeUndefined();
    expect(t.box.events).toContain("host-mounts:apppixr:/pixr-crm-uploads>/var/www/html/public/uploads");
    const app = t.box.apps.find((a) => a.appId === "apppixr")!;
    expect(app.volumes).toEqual([]);
    expect(app.hostMounts).toEqual([{ hostPath: "/pixr-crm-uploads", containerPath: "/var/www/html/public/uploads", readOnly: false }]);
  });
  it("an app Coolify's proxy also forwards TCP or UDP to (a custom router label) is left out, named, instead of losing that traffic at the swap", async () => {
    const t = build({ apps: [web] });
    t.box.ctrs.get(web.ctrId)!.nonHttp = true;
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["app_route_unsupported"] });
    // the same app without that label is taken over as before
    const u = build({ apps: [web] });
    expect((await plan(u)).items[0].skipped).toBeUndefined();
  });
  it("a protected system path or the docker socket is never carried: the app stays out", async () => {
    for (const source of ["/etc", "/var/run/docker.sock"]) {
      const t = build({ apps: [{ ...web, mounts: [{ type: "bind", source, dest: "/host", rw: true }] }] });
      expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["bind_unmapped"] });
    }
  });

  it("an app that shares writable data cannot be rebuilt next to Coolify's copy", async () => {
    await expect(plan(build(), ["app:s1:dbuuid"])).rejects.toMatchObject({ response: { code: "takeover_rebuild_needs_side_by_side" } });
  });
  it("the stored plan and the view carry names, counts and codes only", async () => {
    const t = build();
    const v = await plan(t);
    const stored = JSON.stringify([...t.rows.values()].map((r) => r.plan));
    expect(stored).not.toMatch(/token|secret|password|PRIVATE/i);
    expect(JSON.stringify(v)).not.toMatch(/sha256|tugra_app|[0-9a-f]{64}|"restart"|"image"/);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.plan", meta: expect.objectContaining({ apps: 2 }) }));
  });
});

describe("test", () => {
  it("adopts Coolify's image without a build, aliases the volume without a copy, starts Tugra's proxy with no published port and tests the app that can run alongside", async () => {
    const t = build();
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.status).toBe("TESTING");
    expect(v.failureCode).toBeNull();
    expect(t.box.tags).toEqual(new Set(["tugra_appweb:dep1", "tugra_appdb:dep2"]));
    expect(t.box.aliases.get("tugra_appv_appdb_data")).toBe("dbuuid-data");
    // the public ports still belong to Coolify's proxy
    expect(t.box.coolifyProxy.running).toBe(true);
    expect(t.box.tugraProxy).toEqual({ state: "running", published: false });
    expect(t.box.proxyBinds).toEqual(["none"]);
    // the app that runs alongside is up on Tugra's side and tested; the one sharing data is NOT started next to Coolify's copy
    expect(t.box.tugraRunning).toEqual(new Set(["appweb"]));
    const web = v.items[0];
    expect(web.domains[0]).toMatchObject({ host: "web.example.com", tempCheck: "ok", finalCheck: "pending", cert: "pending" });
    expect(v.items[1].domains[0].tempCheck).toBe("pending");
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true);
  });
  it("a domain whose content differs through Tugra is tested again for a while, then fails with what each side answered, and the swap is then refused", async () => {
    const t = build();
    t.box.differs.add("web.example.com");
    const p = await plan(t);
    const first = await t.svc.test(ACTOR, p.id);
    // inside the window it is not failed: a server that answers wrongly for a minute is not a verdict
    expect(first.items[0].domains[0]).toMatchObject({ tempCheck: "pending", check: { reason: "content_differs" } });
    expect(t.box.events.filter((e) => e === "probe:dark").length).toBe(3); // several tries, with a growing pause
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested", host: "web.example.com" } });
    t.box.clock = new Date(t.box.clock.getTime() + 4 * 60_000);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].domains[0].tempCheck).toBe("failed");
    // 3 comparisons in a row in each of the two calls, kept on the verdict
    expect(v.items[0].domains[0].check).toEqual({ reason: "content_differs", coolify: { status: 200, bytes: 1015, location: null }, tugra: { status: 200, bytes: 1015, location: null }, checks: { readyPolls: 0, comparisons: 6 } });
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_test_failed", host: "web.example.com" } });
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("a redirect through Tugra that Coolify does not give is shown with where it goes, without its query string", async () => {
    const t = build();
    t.box.redirects.set("web.example.com", "https://web.example.com/login");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.clock = new Date(t.box.clock.getTime() + 4 * 60_000);
    const d = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(d).toMatchObject({ tempCheck: "failed", check: { reason: "status_differs", coolify: { status: 200 }, tugra: { status: 301, location: "https://web.example.com/login" } } });
  });
  it("an app that is still starting is not judged: its domain waits for the container to be running and healthy on two polls, then passes", async () => {
    const t = build();
    t.box.booting.set("appweb", 3);
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].domains[0]).toMatchObject({ host: "web.example.com", tempCheck: "ok" });
    expect(v.items[0].domains[0].check).toBeUndefined();
    expect(t.box.events.filter((e) => e === "appready").length).toBeGreaterThanOrEqual(4);
  });
  it("a server that listens a moment after its container turned healthy passes on a later try instead of failing on the first", async () => {
    const t = build();
    t.box.warm.set("web.example.com", 2); // 502 for the first two probes
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].domains[0].tempCheck).toBe("ok");
    expect(t.box.events.filter((e) => e === "probe:dark").length).toBe(3);
  });
  it("a copy that answers 502 for a minute after its container is healthy is waited for in the same call, then compared and passes", async () => {
    const t = build();
    t.box.warm.set("web.example.com", 11); // 11 looks, 5 s apart: 55 s
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].domains[0].tempCheck).toBe("ok");
    expect(v.items[0].domains[0].check).toBeUndefined();
  });
  it("one that never answers inside the 90 s budget is left pending as not ready (not as different), and passes on the next call (the run's poll loop)", async () => {
    const t = build();
    t.box.warm.set("web.example.com", 30);
    const p = await plan(t);
    const first = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(first).toMatchObject({ tempCheck: "pending", check: { reason: "not_ready", tugra: { status: 502 }, checks: { readyPolls: 16, comparisons: 0 } } });
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
  });
  it("a copy that never answers fails as not ready, with how often it was looked at, once the window is over: never as different", async () => {
    const t = build();
    t.box.warm.set("web.example.com", 10_000);
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.clock = new Date(t.box.clock.getTime() + 4 * 60_000);
    const d = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(d).toMatchObject({ tempCheck: "failed", check: { reason: "not_ready", tugra: { status: 502 }, checks: { readyPolls: 34, comparisons: 0 } } });
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_test_failed", host: "web.example.com" } });
  });
  it("a test that cannot be made at all does not leave an earlier pass standing: the domain is untested again and the swap is refused", async () => {
    const t = build();
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
    const exec = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, c: string, ...rest: never[]) => (c.includes("TUGRA_IP_PROBE") && c.includes("IP=127.0.0.1") ? { exitCode: 0, output: "garbage" } : exec(s, c, ...rest));
    const again = await t.svc.test(ACTOR, p.id);
    expect(again.failureCode).toBe("probe_unavailable");
    expect(again.items[0].domains[0]).toMatchObject({ tempCheck: "pending", check: { reason: "no_answer" } });
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested", host: "web.example.com" } });
  });
  it("a retest that is interrupted takes the old passes with it: they are untested in what was saved, and the swap is refused until a test completes", async () => {
    const t = build();
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
    jest.spyOn(t.svc as unknown as { measure: () => Promise<unknown> }, "measure").mockRejectedValueOnce(new Error("agent gone")); // the test dies half way
    await expect(t.svc.test(ACTOR, p.id)).rejects.toThrow("agent gone");
    const saved = (t.rows.get(p.id)!.items as Array<{ domains: Array<{ tempCheck: string }> }>)[0].domains[0];
    expect(saved.tempCheck).toBe("pending");
    expect(t.rows.get(p.id)!.failureCode ?? null).toBeNull(); // nothing was written about the failure: the old pass is all that could have been believed
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested" } });
    // a test that completes writes its verdicts and clears the mark: the switch is open again
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
    expect((await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).status).toBe("SWAPPED");
  });
  it("two apps on one hostname at different paths are not taken over: one pass would stand for both routes", async () => {
    const t = build();
    const p = await plan(t);
    const items = t.rows.get(p.id)!.items as Array<{ domains: Array<{ host: string; path?: string }> }>;
    items[1].domains[0].host = items[0].domains[0].host; // api is served on web's hostname, at another path
    items[0].domains[0].path = "/shop";
    await t.svc.test(ACTOR, p.id);
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_route_ambiguous", host: "web.example.com" } });
    expect((await runState(t, p.id)).gate).toMatchObject({ ok: false, code: "route_ambiguous", host: "web.example.com" });
  });
  it("a live site whose re-read answers once and then fails does not turn a real difference into a pass", async () => {
    const t = build();
    t.box.differs.add("web.example.com");
    t.box.coolifyOutage.set("web.example.com", [false, "second", "second", "second", "second", "second", "second", "second"]); // read twice fine, then first fetch ok and second 502
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0]).toMatchObject({ tempCheck: "pending", check: { reason: "content_differs" } });
  });
  it("an answer that comes after the call's deadline is not taken: the domain stays untested", async () => {
    const t = build();
    const p = await plan(t);
    const exec = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      const r = await exec(s, c, ...rest);
      if (c.includes("tugra-proxy") && c.includes("TUGRA_IP_PROBE")) t.box.clock = new Date(t.box.clock.getTime() + 200_000); // the command ran far past its limit
      return r;
    };
    const d = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(d.tempCheck).toBe("pending");
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested" } });
  });
  it("a takeover left TESTING by an older hub (no completed-test mark) counts as untested: its flags stand for no finished test", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    delete (t.rows.get(p.id)!.rollback as { testDone?: boolean }).testDone; // the shape an older hub wrote
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested" } });
    await t.svc.test(ACTOR, p.id);
    expect((await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).status).toBe("SWAPPED");
  });
  it("a baseline read that comes after the call's deadline is not used: the test is inconclusive and nothing passes", async () => {
    const t = build();
    const p = await plan(t);
    const exec = t.box.exec.bind(t.box);
    let slow = true;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      const r = await exec(s, c, ...rest);
      if (slow && c.includes("TUGRA_IP_PROBE") && c.includes("IP=127.0.0.1")) {
        slow = false;
        t.box.clock = new Date(t.box.clock.getTime() + 200_000); // the first read of Coolify took far past its limit
      }
      return r;
    };
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.failureCode).toBe("probe_unavailable");
    expect(v.items[0].domains[0].tempCheck).toBe("pending");
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested" } });
  });
  it("a healthy fleet whose probes take longer than one call's budget gets through call by call: the gate opens", async () => {
    const fleet: BoxApp[] = Array.from({ length: 25 }, (_, k) => ({ appId: `appf${k}`, itemRef: `app:s1:f${k}uuid`, name: `f${k}`, host: `f${k}.example.com`, ctrId: (k + 1).toString(16).padStart(4, "0").repeat(16), ctrName: `f${k}uuid-20261125T101010`, image: `f${k}uuid:aaa111` }));
    const t = build({ apps: fleet });
    const p = await plan(t);
    const exec = t.box.exec.bind(t.box);
    // every probe command of 10 hosts takes 15 s of the world's clock, and is stopped at the time it was given
    t.box.exec = async (s: string, c: string, timeoutMs?: number, ...rest: never[]) => {
      if (!c.includes("TUGRA_IP_PROBE")) return exec(s, c, timeoutMs as never, ...rest);
      const cost = 15_000;
      if (timeoutMs !== undefined && cost > timeoutMs) {
        t.box.clock = new Date(t.box.clock.getTime() + timeoutMs);
        return { exitCode: 124, output: "" };
      }
      t.box.clock = new Date(t.box.clock.getTime() + cost);
      return exec(s, c, timeoutMs as never, ...rest);
    };
    const first = await t.svc.test(ACTOR, p.id);
    const settled = (v: typeof first) => v.items.flatMap((i) => i.domains).filter((d) => d.tempCheck === "ok").length;
    expect(settled(first)).toBeGreaterThan(0);
    expect(settled(first)).toBeLessThan(25); // one call's budget does not cover the fleet
    let calls = 1;
    while (!(await runState(t, p.id)).gate.ok && calls < 5) {
      await t.svc.test(ACTOR, p.id);
      calls += 1;
    }
    expect((await runState(t, p.id)).gate).toEqual({ ok: true });
    expect(calls).toBeLessThanOrEqual(3);
  });
  it("a pass that is older than its window does not authorize the switch: the owner who comes back late tests again", async () => {
    const t = build();
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
    t.box.clock = new Date(t.box.clock.getTime() + 11 * 60_000); // the go-ahead comes eleven minutes after the pass
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested", host: "web.example.com" } });
    expect((await runState(t, p.id)).gate).toMatchObject({ ok: false, code: "not_tested" });
    await t.svc.test(ACTOR, p.id);
    expect((await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).status).toBe("SWAPPED");
  });
  it("a pass that expires DURING the preflight of the swap does not authorize it: the gate is judged again right before the switch, and nothing is stopped", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const exec = t.box.exec.bind(t.box);
    let aged = false;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      // the first look at Coolify's proxy files happens in the preflight, after the gate at the door; it takes long enough for the pass to go stale
      if (!aged && c.includes("TUGRA_IP_PXCFG")) {
        aged = true;
        t.box.clock = new Date(t.box.clock.getTime() + 11 * 60_000);
      }
      return exec(s, c, ...rest);
    };
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested" } });
    expect(aged).toBe(true);
    expect(t.rows.get(p.id)!.status).toBe("TESTING");
    expect(t.box.coolifyProxy.running).toBe(true); // Coolify still serves: nothing was stopped
    await t.svc.test(ACTOR, p.id);
    expect((await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).status).toBe("SWAPPED");
  });
  it("a redirect whose TARGET changed between two reads of Coolify is a changed answer: the old dark pass is not restored against it", async () => {
    const t = build();
    t.box.coolifyRedirects.set("web.example.com", "https://web.example.com/old");
    t.box.redirects.set("web.example.com", "https://web.example.com/old");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
    const row = t.rows.get(p.id)!;
    const items = row.items as Array<{ domains: Array<{ tempCheck: string; passedAt?: string }>; baselineAt?: Record<string, string> }>;
    items[0].domains[0].passedAt = new Date(t.box.clock.getTime() - 5 * 60_000).toISOString();
    items[0].baselineAt = { "web.example.com": new Date(t.box.clock.getTime() - 15 * 60_000).toISOString() };
    (row.rollback as { testPartial?: boolean }).testPartial = true;
    t.box.coolifyRedirects.set("web.example.com", "https://web.example.com/new"); // same status, same body, another destination
    const d = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(d.tempCheck).not.toBe("ok"); // Tugra still redirects to /old: that is not what Coolify serves now
  });
  it("a pass that is restored from an earlier call is not restored when Coolify's own answer changed in this call", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    // the row as a call that ran out of time leaves it: web passed five minutes ago, its yardstick was read fifteen minutes ago
    const row = t.rows.get(p.id)!;
    const items = row.items as Array<{ domains: Array<{ tempCheck: string; passedAt?: string }>; baselineAt?: Record<string, string> }>;
    items[0].domains[0].passedAt = new Date(t.box.clock.getTime() - 5 * 60_000).toISOString();
    items[0].baselineAt = { "web.example.com": new Date(t.box.clock.getTime() - 15 * 60_000).toISOString() };
    (row.rollback as { testPartial?: boolean }).testPartial = true;
    t.box.coolifyPage.set("web.example.com", "page B"); // the live site changed since: the old pass was made against another page
    const d = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(d.tempCheck).toBe("pending");
    expect(d.check).toMatchObject({ reason: "content_differs" });
  });
  it("an app that starts at the switch needs its Coolify answer read before the switch too: without it, or with an answer whose two fetches disagree, the swap is refused", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const items = t.rows.get(p.id)!.items as Array<{ baseline: Record<string, unknown> }>;
    const kept = items[1].baseline["api.example.com"];
    items[1].baseline = {}; // the exclusive app (api) was never read
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_no_baseline", host: "api.example.com" } });
    items[1].baseline = { "api.example.com": { ...(kept as object), status: 200, status2: 502 } }; // read, but the second fetch failed
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_no_baseline", host: "api.example.com" } });
    items[1].baseline = { "api.example.com": kept };
    expect((await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).status).toBe("SWAPPED");
  });
  it("a Coolify read that ran out of time before it reached an app that starts at the switch does not count as complete: the next call reads what is missing", async () => {
    const t = build({ apps: [...fleetApps(10), data] });
    const p = await plan(t);
    const exec = t.box.exec.bind(t.box);
    let killed = false;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      if (!killed && c.includes("TUGRA_IP_PROBE") && c.includes("IP=127.0.0.1") && c.includes("api.example.com")) {
        killed = true; // the second chunk of the first read (the one with api) is stopped at its limit
        return { exitCode: 124, output: "" };
      }
      return exec(s, c, ...rest);
    };
    await t.svc.test(ACTOR, p.id);
    expect((await runState(t, p.id)).gate).toMatchObject({ ok: false, code: "no_baseline", host: "api.example.com" });
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_no_baseline" } });
    await t.svc.test(ACTOR, p.id); // goes on from what was read
    expect((await runState(t, p.id)).gate).toEqual({ ok: true });
  });
  it("deadlines are on the monotonic clock: the system's time jumping during a call does not cut it short", async () => {
    const t = build();
    const p = await plan(t);
    let m = 0;
    t.box.mono = () => m;
    t.box.sleep = async () => {
      m += 5_000;
      t.box.clock = new Date(t.box.clock.getTime() + 5_000);
    };
    const exec = t.box.exec.bind(t.box);
    let jumped = false;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      if (!jumped && c.includes("tugra-proxy") && c.includes("TUGRA_IP_PROBE")) {
        jumped = true;
        t.box.clock = new Date(t.box.clock.getTime() + 3_600_000); // the wall clock jumps an hour forward
      }
      return exec(s, c, ...rest);
    };
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
  });
  it("the swap itself requires a conclusive latest test, whatever an earlier pass left on the domains", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.rows.get(p.id)!.failureCode = "probe_unavailable"; // the latest test could not be made
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_not_tested" } });
  });
  it("an app whose container never comes up stays pending, reported as not ready, and fails only after the readiness deadline", async () => {
    const t = build();
    t.box.booting.set("appweb", 10_000);
    const p = await plan(t);
    const first = await t.svc.test(ACTOR, p.id);
    expect(first.items[0].domains[0]).toMatchObject({ tempCheck: "pending", check: { reason: "not_ready", coolify: null, tugra: null } });
    expect(t.box.events.filter((e) => e === "probe:dark").length).toBe(0); // never judged while it is not up
    t.box.clock = new Date(t.box.clock.getTime() + 6 * 60_000);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0]).toMatchObject({ tempCheck: "failed", check: { reason: "not_ready" } });
  });
  it("an app whose container exited fails at once as not ready", async () => {
    const t = build();
    t.box.appExits.add("appweb");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0]).toMatchObject({ tempCheck: "failed", check: { reason: "not_ready" } });
  });
  it("a probe that cannot be read is tried again before it is a failure code", async () => {
    const t = build();
    const exec = t.box.exec.bind(t.box);
    let bad = 1;
    t.box.exec = async (s: string, c: string) => {
      if (c.includes("tugra-proxy") && c.includes("TUGRA_IP_PROBE") && bad-- > 0) return { exitCode: 0, output: "garbage" };
      return exec(s, c);
    };
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.failureCode).toBeNull();
    expect(v.items[0].domains[0].tempCheck).toBe("ok");
  });
  it("a page that changes on every request is judged by status only", async () => {
    const t = build();
    t.box.dynamic.add("web.example.com");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("ok");
  });
  it("an image that is not on the box leaves that app out, drops the deployment it made and never tags", async () => {
    const t = build({ apps: [{ ...web, imageId: `sha256:${"a".repeat(64)}` }, data] }); // (the box tells an image by id: each app runs its own)
    t.box.images.delete("webuuid:aaa111");
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0]).toMatchObject({ skipped: true, issues: ["image_missing"] });
    expect(t.box.dropped).toEqual(["dep1"]);
    expect(t.box.tags.has("tugra_appweb:dep1")).toBe(false);
  });
  it("a Tugra volume that already exists and is not the alias leaves the app out", async () => {
    const t = build();
    t.box.aliases.set("tugra_appv_appdb_data", "some-other-volume");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[1]).toMatchObject({ skipped: true, issues: ["volume_alias_foreign"] });
  });
  it("an app Tugra could not start is left out with its reason", async () => {
    const t = build();
    t.box.failAdopted.add("appweb");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
  });
  it("no curl on the box is a failure code, not a pass", async () => {
    const t = build();
    t.box.noCurl = true;
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.failureCode).toBe("probe_unavailable");
    expect(v.items[0].domains[0].tempCheck).toBe("pending");
  });
  it("can be pressed again and does not repeat what is done", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.events.filter((e) => e.startsWith("tag:")).length).toBe(2);
    expect(t.box.proxyBinds).toEqual(["none"]);
  });
  it("only one action runs at a time per takeover", async () => {
    const t = build();
    const p = await plan(t);
    const slow = t.svc.test(ACTOR, p.id);
    await expect(t.svc.test(ACTOR, p.id)).rejects.toMatchObject({ response: expect.anything() });
    await slow;
  });
  it("an app built with Tugra (the owner's choice) is started by a normal deploy and read back on the next test", async () => {
    const t = build({ apps: [web] });
    const p = await plan(t, ["app:s1:webuuid"]);
    const v1 = await t.svc.test(ACTOR, p.id);
    expect(v1.items[0].buildMode).toBe("rebuild-verify");
    expect(v1.items[0].domains[0].tempCheck).toBe("pending");
    expect(t.box.tags.size).toBe(0); // no image adopted
    t.box.deployStates.set("build1", "SUCCESS");
    t.box.tugraRunning.add("appweb");
    const v2 = await t.svc.test(ACTOR, p.id);
    expect(v2.items[0].domains[0].tempCheck).toBe("ok");
  });
  it("a failed rebuild leaves the app out", async () => {
    const t = build({ apps: [web] });
    const p = await plan(t, ["app:s1:webuuid"]);
    await t.svc.test(ACTOR, p.id);
    t.box.deployStates.set("build1", "FAILED");
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["rebuild_failed"] });
  });
});

describe("swap", () => {
  it("needs a passed test, the typed server name and the owner", async () => {
    const t = build();
    const p = await plan(t);
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: expect.objectContaining({ message: "takeover_not_tested" }) });
    await t.svc.test(ACTOR, p.id);
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "wrong" })).rejects.toBeInstanceOf(BadRequestException);
    expect(t.box.coolifyProxy.running).toBe(true);
    const lesser = build({ role: Role.ADMIN });
    await expect(lesser.svc.swap(ACTOR, "tk1", { confirm: "x" })).rejects.toBeInstanceOf(NotFoundException);
  });
  it("takes the ports in order: Coolify's data owner stops before Tugra's starts, certificates are in place before the proxies change, Coolify's proxy stops before Tugra's publishes", async () => {
    const t = build();
    const v = await swapOk(t);
    expect(v.status).toBe("SWAPPED");
    const ev = t.box.events;
    const at = (e: string) => ev.indexOf(e);
    expect(at("policy:no")).toBeLessThan(at("coolify-ctr:stop:dbuuid-20261125T101010"));
    expect(at("coolify-ctr:stop:dbuuid-20261125T101010")).toBeLessThan(at("tugra-app:start:appdb"));
    expect(at("tugra-app:start:appdb")).toBeLessThan(at("fallback:install:api.example.com"));
    expect(at("fallback:install:web.example.com")).toBeLessThan(at("coolify-proxy:stop"));
    expect(at("coolify-proxy:stop")).toBeLessThan(at("bind:public"));
    expect(at("bind:public")).toBeLessThan(ev.lastIndexOf("proxy:start:public"));
    expect(t.box.coolifyProxy).toEqual({ running: false, restart: "no" });
    expect(t.box.tugraProxy).toEqual({ state: "running", published: true });
    // every moved app's Coolify copy is stopped once Tugra serves it: the one sharing data before Tugra's starts, the side-by-side one once the ports moved
    expect(t.box.ctrs.get(H("a"))!.running).toBe(false);
    expect(t.box.ctrs.get(H("a"))!.restart).toBe("no");
    expect(t.box.ctrs.get(H("b"))!.running).toBe(false);
    // every domain was checked again through the proxy that now owns the box, and Coolify's certificate stands in until a new one is verified
    expect(v.items.flatMap((i) => i.domains).map((d) => [d.finalCheck, d.cert])).toEqual([["ok", "fallback"], ["ok", "fallback"]]);
  });
  it("two containers are never running on the same writable data", async () => {
    const t = build();
    await swapOk(t); // the fake throws if Tugra's copy starts while Coolify's still runs; reaching here proves the order
    expect(t.box.tugraRunning).toEqual(new Set(["appweb", "appdb"]));
  });
  it("a domain that fails after the swap is shown as failed and the takeover stays swapped for the owner to decide", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.differs.add("api.example.com"); // the exclusive app answers differently once Tugra serves it
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(v.items[1].domains[0].finalCheck).toBe("failed");
    expect(v.giveBackAvailable).toBe(true);
  });
  it("a domain that is not answering right after the switch is waited for, then compared: it passes instead of being called failed on the first look", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.warmFinal.set("api.example.com", 3); // the app Tugra starts at the switch answers 502 for its first looks
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.items[1].domains[0].finalCheck).toBe("ok");
    expect(v.items[1].domains[0].finalCheckInfo).toBeUndefined();
  });
  it("a different answer right after the switch is looked at again and passes when the next look is the same", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.differsFinal.set("api.example.com", 1); // a page that is still rendering
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.items[1].domains[0].finalCheck).toBe("ok");
  });
  it("a domain that really answers differently after the switch still fails, with the reason and how many looks it took", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.differs.add("api.example.com");
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.items[1].domains[0].finalCheck).toBe("failed");
    expect(v.items[1].domains[0].finalCheckInfo).toMatchObject({ reason: "content_differs", checks: { readyPolls: 0, comparisons: 3 } });
  });
  it("a domain that never answers after the switch fails as not ready, not as different", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.warmFinal.set("api.example.com", 10_000);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.items[1].domains[0].finalCheck).toBe("failed");
    // the check right after the switch holds the takeover's lock, so it has 60 s (12 looks), not the dark test's 90
    expect(v.items[1].domains[0].finalCheckInfo).toMatchObject({ reason: "not_ready", tugra: { status: 502 }, checks: { readyPolls: 12, comparisons: 0 } });
  });
  it("a verify pass keeps the counts of the check right after the switch and adds its own: it does not start them over", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.warmFinal.set("api.example.com", 10_000);
    const first = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(first.items[1].domains[0].finalCheckInfo?.checks).toEqual({ readyPolls: 12, comparisons: 0 });
    const later = await t.svc.verify(ACTOR, p.id);
    // a later pass does not wait for an answer: it compares (the copy answers 502, which is a mismatch) and adds those to what was counted
    expect(later.items[1].domains[0].finalCheck).toBe("failed");
    expect(later.items[1].domains[0].finalCheckInfo?.checks).toEqual({ readyPolls: 12, comparisons: 3 });
  });
  it("the page that was accepted as Coolify's is the one held to after the switch: a live site that changed while the copy was waited for does not fail the check", async () => {
    const t = build();
    t.box.warm.set("web.example.com", 2);
    let dark = 0;
    t.box.onScript = (s) => {
      if (s.includes("tugra-proxy") && s.includes("TUGRA_IP_PROBE") && ++dark === 2) {
        t.box.coolifyPage.set("web.example.com", "page B"); // the live site changes while the copy is still starting, and the copy comes up serving the new page
        t.box.tugraPage.set("web.example.com", "page B");
      }
    };
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0]).toMatchObject({ tempCheck: "ok" });
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.items[0].domains[0]).toMatchObject({ tempCheck: "ok", finalCheck: "ok" });
  });
  it("a live site that errors during the retests does not turn a real difference into a pass", async () => {
    const t = build();
    t.box.differs.add("web.example.com");
    t.box.coolifyOutage.set("web.example.com", [false, true, true, true, true, true, true, true]); // read once (healthy), then 502 on every re-read
    const p = await plan(t);
    const first = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(first).toMatchObject({ tempCheck: "pending", check: { reason: "content_differs", coolify: { status: 200 } } });
    t.box.clock = new Date(t.box.clock.getTime() + 4 * 60_000);
    const later = (await t.svc.test(ACTOR, p.id)).items[0].domains[0];
    expect(later).toMatchObject({ tempCheck: "failed", check: { reason: "content_differs", coolify: { status: 200 } } });
  });
  it("a Coolify proxy that will not stop reverses the switch by itself and ends FAILED with the reason", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failProxyStop = true;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("swap_stop_failed");
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true); // Coolify's container is back
    expect(t.box.ctrs.get(H("b"))!.restart).toBe("unless-stopped"); // with its recorded restart policy
    expect(t.box.coolifyProxy.running).toBe(true);
    expect(t.box.tugraRunning.has("appdb")).toBe(false);
  });
  it("Tugra's proxy failing to take the ports puts Coolify's proxy back", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const orig = t.box.startProxy.bind(t.box);
    t.box.startProxy = async () => {
      if (t.box.bind === "public") throw new Error("boom");
      return orig();
    };
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("swap_start_failed");
    expect(t.box.coolifyProxy).toEqual({ running: true, restart: "unless-stopped" });
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true);
  });
  it("a Coolify container that will not stop aborts before anything else is touched", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failStopCtr.add(H("b"));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.failureCode).toBe("exclusive_stop_failed");
    expect(t.box.coolifyProxy.running).toBe(true);
    expect(t.box.tugraProxy.published).toBe(false);
  });
  it("a restart-policy change that fails for some containers still gives every recorded policy back", async () => {
    const data2: BoxApp = { ...data, appId: "appdb2", itemRef: "app:s1:db2uuid", name: "api2", host: "api2.example.com", ctrId: H("d"), ctrName: "db2uuid-20261125T101010", image: "db2uuid:ddd444", mounts: [{ type: "volume", source: "db2uuid-data", dest: "/data", rw: true }] };
    const t = build({ apps: [web, data, data2] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failPolicyNo.add(H("d"));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("exclusive_policy_failed");
    // the first container did get policy "no" before the failure: it has its recorded policy back, and both still run
    for (const id of [H("b"), H("d")]) {
      expect(t.box.ctrs.get(id)!.restart).toBe("unless-stopped");
      expect(t.box.ctrs.get(id)!.running).toBe(true);
    }
    expect(t.box.coolifyProxy.running).toBe(true);
    expect(t.box.tugraProxy.published).toBe(false);
  });
  it("audits the swap with counts only", async () => {
    const t = build();
    await swapOk(t);
    const call = t.audit.log.mock.calls.map((c) => c[0] as { action: string; meta: Record<string, unknown> }).find((c) => c.action === "coolify.takeover.swap")!;
    expect(call.meta).toMatchObject({ apps: 2, switched: 1, domains: 2, fallbacks: 2 });
    expect(JSON.stringify(call)).not.toMatch(/example\.com|webuuid|[0-9a-f]{64}/);
    expect(call.meta).not.toHaveProperty("fallbackUnread"); // every store was read
  });
  it("Coolify's certificate store is read in the HOST's namespaces (the agent's container has no /data/coolify), probes and certificate checks on the host network", async () => {
    const t = build();
    await swapOk(t);
    const sent = t.box.execOpts;
    const fallback = sent.filter((x) => x.script.includes("TUGRA_IP_FALLBACK") && !x.script.includes("TUGRA_IP_FALLBACK_REMOVED"));
    expect(fallback.length).toBeGreaterThan(0);
    for (const f of fallback) expect(f.hostNamespaces).toBe(true);
    const probes = sent.filter((x) => x.script.includes("TUGRA_IP_PROBE"));
    expect(probes.length).toBeGreaterThan(0);
    for (const p of probes) expect(p.hostNetwork).toBe(true);
  });
  it("a store that cannot be read is said in the swap audit (every host would serve the proxy's default certificate until a new one is issued)", async () => {
    const t = build();
    // as if the store were not there for the helper: the install answers noacme for every host
    const exec = t.box.exec.bind(t.box);
    t.box.exec = (async (srv: string, script: string, ms?: number) => exec(srv, script, ms, undefined)) as typeof t.box.exec;
    await swapOk(t);
    const call = t.audit.log.mock.calls.map((c) => c[0] as { action: string; meta: Record<string, unknown> }).find((c) => c.action === "coolify.takeover.swap")!;
    expect(call.meta).toMatchObject({ fallbacks: 0, fallbackUnread: 2 });
  });
});

describe("verify: new certificates", () => {
  it("replaces the fallback with a new Let's Encrypt certificate per domain, then the takeover is VERIFIED", async () => {
    const t = build();
    const p = await swapOk(t);
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("VERIFIED");
    expect(v.items.flatMap((i) => i.domains).map((d) => d.cert)).toEqual(["issued", "issued"]);
    expect(t.box.fallback.size).toBe(0);
    expect(t.box.leIssued).toEqual(new Set(["web.example.com", "api.example.com"]));
  });
  it("when no new certificate comes, Coolify's goes back, the domain is failed, and it is tried again later", async () => {
    const t = build({ apps: [web] });
    t.box.leWorks = false;
    const p = await swapOk(t);
    const v1 = await t.svc.verify(ACTOR, p.id);
    expect(v1.status).toBe("SWAPPED");
    expect(v1.items[0].domains[0].cert).toBe("failed");
    expect(t.box.fallback.has("web.example.com")).toBe(true); // the domain keeps a valid certificate
    expect(t.box.sleeps).toBeGreaterThan(0);
    t.box.leWorks = true;
    const v2 = await t.svc.verify(ACTOR, p.id);
    expect(v2.status).toBe("VERIFIED");
  });
  it("a host Coolify's proxy serves from its own file is named and the swap does not start: nothing of Coolify's is stopped", async () => {
    const u = build({ apps: [web] });
    u.box.proxyCfg = ["TUGRA_IP_PXCFG|file|nas.yaml|yaml", "TUGRA_IP_PXCFG|line|nas.yaml|http:", "TUGRA_IP_PXCFG|line|nas.yaml|  routers:", "TUGRA_IP_PXCFG|line|nas.yaml|    nas:", "TUGRA_IP_PXCFG|line|nas.yaml|      rule: Host(`nas.example.com`)", "TUGRA_IP_PXCFG_END"].join("\n");
    const planned = await plan(u);
    expect(planned.proxyConfig?.files).toEqual([{ file: "nas.yaml", state: "not_carried", routers: [{ name: "nas", hosts: ["nas.example.com"] }], middlewares: [], certs: 0 }]);
    await u.svc.test(ACTOR, planned.id);
    await expect(u.svc.swap(ACTOR, planned.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_proxy_routes", files: "nas.yaml (nas.example.com)" } });
    expect(u.box.events.some((e) => e.startsWith("coolify-ctr:stop") || e.startsWith("fallback:install"))).toBe(false);
  });
  it("a server whose proxy files cannot be read is not switched on the guess that there are none", async () => {
    const u = build({ apps: [web] });
    u.box.proxyCfg = "";
    const planned = await plan(u);
    expect(planned.proxyConfig).toMatchObject({ unread: true });
    await u.svc.test(ACTOR, planned.id);
    await expect(u.svc.swap(ACTOR, planned.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_proxy_routes" } });
  });
  it("Coolify's answer for unknown hosts (its 503 catch-all) is carried at the switch and goes again at the give-back", async () => {
    const t = build({ apps: [web] });
    t.box.proxyCfg = ["TUGRA_IP_PXCFG|file|default_redirect_503.yaml|yaml", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|http:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|  routers:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|    catchall:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|      rule: PathPrefix(`/`)", "TUGRA_IP_PXCFG_END"].join("\n");
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    expect(t.box.catchall).toBe(true);
    expect(p.proxyConfig?.catchall).toEqual({ kind: "503" });
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.catchall).toBe(false);
  });
  const catchallPageCfg = ["TUGRA_IP_PXCFG|file|default_redirect_503.yaml|yaml", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|http:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|  routers:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|    catchall:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|      rule: PathPrefix(`/`)", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|      middlewares:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|        - error-pages", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|  middlewares:", "TUGRA_IP_PXCFG|line|default_redirect_503.yaml|    error-pages:", "TUGRA_IP_PXCFG|errorpage|ok", "TUGRA_IP_PXCFG_END"].join("\n");
  it("Coolify's own error page for unknown hosts is served by Tugra after the switch and removed at the give-back", async () => {
    const t = build({ apps: [web] });
    t.box.proxyCfg = catchallPageCfg;
    const p = await swapOk(t);
    expect(t.box.errorPage).toBe(true);
    expect(t.box.events.indexOf("errorpage:install")).toBeLessThan(t.box.events.indexOf("catchall:install"));
    expect(p.proxyConfig?.catchall).toEqual({ kind: "503", errorPage: true, pageCarried: true });
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.errorPage).toBe(false);
  });
  it("an error page whose server does not start leaves the plain 503, the switch goes on and the plan says so", async () => {
    const t = build({ apps: [web] });
    t.box.proxyCfg = catchallPageCfg;
    t.box.errorPageFails = true;
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    expect(t.box.catchall).toBe(true);
    expect(p.proxyConfig?.catchall).toEqual({ kind: "503", errorPage: true, pageCarried: false });
  });
  it("Coolify's certificate that is valid for weeks is kept: nothing is taken away, so no client ever sees the proxy's default certificate", async () => {
    const t = build({ apps: [web] });
    t.box.certEnds.set("web.example.com", "Jan 30 10:00:00 2027 GMT"); // 65 days after the clock
    const p = await swapOk(t);
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("VERIFIED");
    expect(v.items[0].domains[0].cert).toBe("kept");
    expect(t.box.fallback.has("web.example.com")).toBe(true);
    expect(t.box.events.filter((e) => e.startsWith("fallback:remove"))).toEqual([]);
    // the owner's "Try again" and the timer never re-order a certificate that is still valid
    await t.svc.verify(ACTOR, p.id);
    await t.svc.sweepFallbacks();
    expect(t.box.events.filter((e) => e.startsWith("fallback:remove"))).toEqual([]);
  });
  it("a kept certificate is renewed by the timer once it enters its last 30 days, and only then", async () => {
    const t = build({ apps: [web] });
    t.box.certEnds.set("web.example.com", "Jan 30 10:00:00 2027 GMT");
    const p = await swapOk(t);
    expect((await t.svc.verify(ACTOR, p.id)).status).toBe("VERIFIED");
    t.box.clock = new Date("2027-01-05T10:00:00Z"); // 25 days left
    expect(await t.svc.sweepFallbacks()).toBe(1);
    const v = await t.svc.get(ACTOR, p.id);
    expect(v.items[0].domains[0].cert).toBe("issued");
    expect(v.status).toBe("VERIFIED");
  });
  it("Let's Encrypt's weekly limit per registered domain is kept across takeovers: with no order left, Coolify's valid certificate stays served", async () => {
    const t = build({ apps: [web] });
    t.box.certEnds.set("web.example.com", "Dec 10 10:00:00 2026 GMT"); // 14 days left: due now
    const p = await swapOk(t);
    const orders = Array.from({ length: 40 }, () => t.box.clock.toISOString());
    t.rows.set("other", { ...t.rows.get(p.id)!, id: "other", status: "VERIFIED", items: [{ ...(t.rows.get(p.id)!.items as object[])[0], certOrders: { "api.example.com": orders } }] } as never);
    const v = await t.svc.verify(ACTOR, p.id);
    expect(t.box.events.filter((e) => e.startsWith("fallback:remove"))).toEqual([]);
    expect(v.items[0].domains[0].cert).toBe("fallback");
    expect(t.box.fallback.has("web.example.com")).toBe(true);
  });
  it("stops retrying a domain after the attempts are used and never marks it done (the timer and the run's polls never give new attempts)", async () => {
    const t = build({ apps: [web] });
    t.box.leWorks = false;
    const id = await swapRun(t);
    for (let i = 0; i < 5; i++) await t.svc.runVerify(ACTOR, "run1");
    const view = await t.svc.get(ACTOR, id);
    expect(view.status).toBe("SWAPPED");
    expect(view.items[0].domains[0].cert).toBe("failed");
    const removes = t.box.events.filter((e) => e === "fallback:remove:web.example.com").length;
    expect(removes).toBe(3);
  });
  it("after the owner fixed the cause, a manual check tries again (new attempts) and the new certificate is recognised", async () => {
    const t = build({ apps: [web] });
    t.box.leWorks = false;
    const id = await swapRun(t);
    for (let i = 0; i < 4; i++) await t.svc.runVerify(ACTOR, "run1");
    expect((await t.svc.runVerify(ACTOR, "run1")).certWorkLeft).toBe(false); // used up: nothing more on its own
    expect((await t.svc.get(ACTOR, id)).items[0].domains[0].cert).toBe("failed");
    t.box.leWorks = true;
    const v = await t.svc.verify(ACTOR, id);
    expect(v.status).toBe("VERIFIED");
    expect(v.items[0].domains[0].cert).toBe("issued");
  });
  it("a retry of the run's step gives new attempts too, a plain poll does not", async () => {
    const t = build({ apps: [web] });
    t.box.leWorks = false;
    await swapRun(t);
    for (let i = 0; i < 4; i++) await t.svc.runVerify(ACTOR, "run1");
    t.box.leWorks = true;
    expect((await t.svc.runVerify(ACTOR, "run1")).verified).toBe(false);
    expect((await t.svc.runVerify(ACTOR, "run1", { retry: true })).verified).toBe(true);
  });
  it("a certificate the proxy obtained on its own after the attempts were used is recognised by the timer, without taking anything away", async () => {
    const t = build({ apps: [web] });
    t.box.leWorks = false;
    const id = await swapRun(t);
    for (let i = 0; i < 4; i++) await t.svc.runVerify(ACTOR, "run1");
    expect(t.box.events.filter((e) => e === "fallback:remove:web.example.com").length).toBe(3);
    t.box.leIssued.add("web.example.com"); // the proxy got one by itself
    expect(await t.svc.sweepFallbacks()).toBe(1);
    const v = await t.svc.get(ACTOR, id);
    expect(v.status).toBe("VERIFIED");
    expect(v.items[0].domains[0].cert).toBe("issued");
    expect(t.box.events.filter((e) => e === "fallback:remove:web.example.com").length).toBe(4); // only the one that goes once the new certificate stands
  });
  it("a certificate that arrives late is recognised by the timer even when the takeover already shows a failure (fallback_overdue)", async () => {
    const t = build({ apps: [web] });
    t.box.leWorks = false;
    const id = await swapRun(t);
    for (let i = 0; i < 4; i++) await t.svc.runVerify(ACTOR, "run1"); // attempts used
    t.box.clock = new Date(t.box.clock.getTime() + 11 * 60_000);
    await t.svc.sweepFallbacks();
    const stuck = await t.svc.get(ACTOR, id);
    expect(stuck.status).toBe("SWAPPED");
    expect(stuck.failureCode).toBe("fallback_overdue");
    t.box.leIssued.add("web.example.com"); // the proxy got one by itself, late
    expect(await t.svc.sweepFallbacks()).toBe(1);
    const v = await t.svc.get(ACTOR, id);
    expect(v.status).toBe("VERIFIED");
    expect(v.failureCode ?? null).toBeNull();
    expect(v.items[0].domains[0].cert).toBe("issued");
  });
  it("handles a few domains per call", async () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ ...web, appId: `app${i}`, itemRef: `app:s1:u${i}`, host: `h${i}.example.com`, ctrId: H(String(i)), ctrName: `u${i}-20261125T101010`, image: `u${i}:1` }));
    const t = build({ apps: many });
    const p = await swapOk(t);
    const v = await t.svc.verify(ACTOR, p.id);
    const issued = v.items.flatMap((i) => i.domains).filter((d) => d.cert === "issued").length;
    expect(issued).toBe(5);
    expect(v.status).toBe("SWAPPED");
    expect((await t.svc.verify(ACTOR, p.id)).status).toBe("VERIFIED");
  });
  it("the hub works on the certificates by itself after the swap, as the owner who planned it, and audits it as automatic", async () => {
    const t = build();
    const p = await swapOk(t);
    expect(await t.svc.sweepFallbacks()).toBe(1);
    const v = await t.svc.get(ACTOR, p.id);
    expect(v.status).toBe("VERIFIED");
    expect(t.box.fallback.size).toBe(0);
    const call = t.audit.log.mock.calls.map((c) => c[0] as { actor: string; action: string; meta: Record<string, unknown> }).filter((c) => c.action === "coolify.takeover.verify");
    expect(call).toHaveLength(1);
    expect(call[0]).toMatchObject({ actor: ACTOR, meta: expect.objectContaining({ auto: true, issued: 2 }) });
    // nothing left to do: the next tick leaves it alone
    expect(await t.svc.sweepFallbacks()).toBe(0);
  });
  it("the timer only touches swapped takeovers and never one whose planner is no longer an owner", async () => {
    const t = build();
    await plan(t); // PLANNED: not swept
    expect(await t.svc.sweepFallbacks()).toBe(0);
    expect(t.box.events).toEqual([]);
    const u = build();
    await swapOk(u);
    u.access.teamRole.mockResolvedValue(Role.ADMIN);
    const before = u.box.scripts.length;
    expect(await u.svc.sweepFallbacks()).toBe(0);
    expect(u.box.scripts).toHaveLength(before);
  });
  it("Coolify's certificate served past the limit is a visible failure, kept while the box keeps a valid certificate", async () => {
    const t = build({ apps: [web] });
    t.box.leWorks = false;
    const p = await swapOk(t);
    await t.svc.sweepFallbacks();
    expect((await t.svc.get(ACTOR, p.id)).failureCode ?? null).toBeNull(); // still inside the window
    t.box.clock = new Date(t.box.clock.getTime() + 11 * 60_000);
    await t.svc.sweepFallbacks();
    const v = await t.svc.get(ACTOR, p.id);
    expect(v.status).toBe("SWAPPED");
    expect(v.failureCode).toBe("fallback_overdue");
    expect(t.box.fallback.has("web.example.com")).toBe(true);
    // attempts are used and the failure is shown: the timer makes no further attempt (it only looks whether a certificate came by itself)
    for (let i = 0; i < 4; i++) await t.svc.sweepFallbacks();
    expect(t.box.events.filter((e) => e === "fallback:remove:web.example.com").length).toBeLessThanOrEqual(3);
    const rows = t.audit.log.mock.calls.filter((c) => (c[0] as { action: string }).action === "coolify.takeover.verify").length;
    await t.svc.sweepFallbacks();
    expect(t.audit.log.mock.calls.filter((c) => (c[0] as { action: string }).action === "coolify.takeover.verify").length).toBe(rows);
    expect(t.audit.log.mock.calls.some((c) => (c[0] as { meta?: { failure?: string } }).meta?.failure === "fallback_overdue")).toBe(true);
  });
  it("a box without openssl is a failed check that stays visible, not a silent stop", async () => {
    const t = build({ apps: [web] });
    t.box.noOpenssl = true;
    const p = await swapOk(t);
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("SWAPPED");
    expect(v.failureCode).toBe("cert_check_unavailable");
    expect(v.items[0].domains[0].cert).toBe("failed");
    expect(t.box.fallback.has("web.example.com")).toBe(true);
    // sticky across later passes, and the timer leaves it alone
    expect((await t.svc.verify(ACTOR, p.id)).failureCode).toBe("cert_check_unavailable");
    expect(await t.svc.sweepFallbacks()).toBe(0);
  });
  it("is refused before the swap", async () => {
    const t = build();
    const p = await plan(t);
    await expect(t.svc.verify(ACTOR, p.id)).rejects.toBeInstanceOf(ConflictException);
  });
});

describe("give back", () => {
  it("one step puts Coolify back as it was found: containers with their policy, the proxy with its policy, Tugra's copies stopped, fallback gone, bind restored", async () => {
    const t = build();
    const p = await swapOk(t);
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(v.giveBackAvailable).toBe(false);
    expect(v.finishedAt).not.toBeNull();
    expect(t.box.coolifyProxy).toEqual({ running: true, restart: "unless-stopped" });
    expect(t.box.ctrs.get(H("b"))).toMatchObject({ running: true, restart: "unless-stopped" });
    expect(t.box.ctrs.get(H("a"))!.running).toBe(true);
    expect(t.box.tugraRunning.size).toBe(0);
    expect(t.box.tugraProxy.published).toBe(false);
    expect(t.box.fallback.size).toBe(0);
    expect(t.box.bind).toBe("public"); // what it was before
    expect(v.items.flatMap((i) => i.domains).map((d) => [d.finalCheck, d.cert])).toEqual([["pending", "pending"], ["pending", "pending"]]);
  });
  it("Coolify's exclusive container starts again BEFORE the proxy goes back and Tugra's copy stops before it starts (never two on one data)", async () => {
    const t = build();
    const p = await swapOk(t);
    t.box.events.length = 0;
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    const at = (e: string) => t.box.events.indexOf(e);
    expect(at("tugra-app:stop:appdb")).toBeLessThan(at("coolify-ctr:start:dbuuid-20261125T101010"));
    expect(at("coolify-ctr:start:dbuuid-20261125T101010")).toBeLessThan(at("proxy:reverse"));
  });
  it("works from a takeover that was only tested: Coolify's proxy is never touched and Tugra's dark proxy is stopped", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.events).not.toContain("coolify-proxy:stop");
    expect(t.box.events).not.toContain("proxy:reverse");
    expect(t.box.tugraProxy.state).toBe("exited");
    expect(t.box.tugraRunning.size).toBe(0);
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("works from a takeover that was only planned: nothing on the box changes", async () => {
    const t = build();
    const p = await plan(t);
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.events.filter((e) => !e.startsWith("probe"))).toEqual([]);
  });
  it("needs the typed server name and the owner, and cannot be repeated once given back", async () => {
    const t = build();
    const p = await swapOk(t);
    await expect(t.svc.giveBack(ACTOR, p.id, { confirm: "nope" })).rejects.toBeInstanceOf(BadRequestException);
    expect(t.box.coolifyProxy.running).toBe(false);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    await expect(t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" })).rejects.toBeInstanceOf(ConflictException);
  });
  it("a step that fails ends FAILED and pressing it again finishes the job", async () => {
    const t = build();
    const p = await swapOk(t);
    t.box.coolifyProxy.running = false;
    const orig = t.box.exec.bind(t.box);
    let fail = true;
    t.box.exec = async (s: string, script: string) => {
      if (fail && script.includes('docker start "$ID"')) {
        const r = await orig(s, script);
        return { exitCode: 0, output: r.output.replace("TUGRA_SWAP_SOURCE_RUNNING=true", "TUGRA_SWAP_SOURCE_RUNNING=false") };
      }
      return orig(s, script);
    };
    const v1 = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v1.status).toBe("FAILED");
    expect(v1.failureCode).toBe("give_back_failed");
    fail = false;
    const v2 = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v2.status).toBe("GIVEN_BACK");
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true);
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("audits the give-back", async () => {
    const t = build();
    const p = await swapOk(t);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.give-back", meta: expect.objectContaining({ ok: true }) }));
  });
});

describe("safety across the whole flow", () => {
  it("no script ever removes, kills, prunes or deletes anything, and none asks for an environment or a key (but the named variables Coolify's deploy added, read by name and base64)", async () => {
    const t = build();
    const p = await swapOk(t);
    await t.svc.verify(ACTOR, p.id);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.scripts.length).toBeGreaterThan(10);
    for (const raw of t.box.scripts) {
      const s = ownRemovals(raw);
      expect(s).not.toMatch(/docker\s+(rm|kill|prune|rmi|system)\b/);
      expect(s).not.toMatch(/volume\s+(rm|prune)|image\s+(rm|prune)/);
      expect(s).not.toMatch(/printenv|docker\s+exec/);
      // the app runtime read is the one script that reads the environment, and every line that does pipes it to the host-side hash
      const envLines = s.split("\n").filter((l) => l.includes(".Config.Env"));
      if (s.includes("TUGRA_IP_APPRUN")) expect(envLines.every((l) => /\| envh "\$1" i?env$/.test(l.trim()))).toBe(true);
      // the read of Coolify's own variables names each one it wants (a template that keeps only those) and prints it base64-wrapped, never in plain
      else if (s.includes("TUGRA_IP_APPENV")) expect(envLines.every((l) => /\{\{if eq \$k "[A-Za-z_][A-Za-z0-9_.-]*"( "[A-Za-z_][A-Za-z0-9_.-]*")*\}\}.*\| while IFS= read -r l;.*base64/.test(l.trim()))).toBe(true);
      else expect(envLines).toEqual([]);
    }
  });
  it("the Coolify proxy is only ever addressed by the id recorded at plan time", async () => {
    const t = build();
    await swapOk(t);
    const stops = t.box.scripts.filter((s) => s.includes('docker update --restart=no "$ID"'));
    expect(stops).toHaveLength(1);
    expect(stops[0]).toContain(`ID='${PROXY_ID}'`);
  });
  it("a non-member can read nothing about a takeover", async () => {
    const t = build();
    const p = await plan(t);
    (t.access.teamRole as jest.Mock).mockResolvedValue(null);
    await expect(t.svc.get(ACTOR, p.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(t.svc.test(ACTOR, p.id)).rejects.toBeInstanceOf(NotFoundException);
    await expect(t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" })).rejects.toBeInstanceOf(NotFoundException);
  });
  it("a swap run cannot be tested again once the ports are Tugra's", async () => {
    const t = build();
    const p = await swapOk(t);
    await expect(t.svc.test(ACTOR, p.id)).rejects.toBeInstanceOf(ConflictException);
  });
  it("the DTO refuses unknown fields and a bad item ref", () => {
    expect(() => PlanSchema.parse({ serverId: "s", opId: "o", extra: 1 })).toThrow();
    expect(() => PlanSchema.parse({ serverId: "s", opId: "o", rebuild: ["database:x:y"] })).toThrow();
  });
});

// ───────────────────────────── databases ─────────────────────────────

const pg: BoxDb = { dbId: "db1", itemRef: "database:s1:pguuid", name: "main", engine: "POSTGRES", ctrId: H("c"), ctrName: "pguuid", image: "postgres:16-alpine", rows: 42 };
const withDb = (o: { apps?: BoxApp[]; db?: Partial<BoxDb> } = {}) => build({ apps: o.apps ?? [web], dbs: [{ ...pg, ...o.db }] });
const dbItem = (v: { items: Array<{ itemRef: string; kind?: string }> }) => v.items.find((i) => i.itemRef === pg.itemRef) as { itemRef: string; kind?: string; skipped?: boolean; exclusive?: boolean; issues?: string[]; verify?: { level: string; state: string } };

describe("databases in the takeover", () => {
  it("plan maps a database to the container Coolify runs for it: always switched, never tested alongside, checked by row counts for postgres", async () => {
    const t = withDb();
    const v = await plan(t);
    expect(dbItem(v)).toMatchObject({ kind: "database", exclusive: true, verify: { level: "counts", state: "pending" } });
    expect(dbItem(v).skipped).toBeUndefined();
    expect(t.box.events).toEqual([]); // reading changed nothing
  });
  it("an app that talks to a taken-over database starts after it at the switch; one that does not is tested alongside as before", async () => {
    const t = withDb({ apps: [web, { ...data, appId: "appother", itemRef: "app:s1:otheruuid", host: "other.example.com", ctrId: H("d"), ctrName: "otheruuid-20261125T101010", image: "otheruuid:ccc", mounts: undefined }] });
    t.box.mentions.add("appweb");
    const v = await plan(t);
    expect(v.items.find((i) => i.itemRef === web.itemRef)).toMatchObject({ afterSwitch: true });
    expect(v.items.find((i) => i.itemRef === "app:s1:otheruuid")?.afterSwitch).toBeUndefined();
  });
  describe("an app that reaches the database by name is on the database network", () => {
    const webState = (t: ReturnType<typeof withDb>) => (JSON.parse(JSON.stringify([...t.rows.values()].pop()!.items)) as Array<{ itemRef: string; dbNetworkPrior?: boolean }>).find((i) => i.itemRef === web.itemRef)!;
    it("joins it through its own record before its copy is made, and leaves it again at the give-back", async () => {
      const t = withDb();
      t.box.mentions.add("appweb");
      t.box.appDbNetOff.add("appweb"); // a run whose env remap did not link it (the live failure: the name it uses resolved nowhere)
      const v = await swapOk(t);
      expect(v.status).toBe("SWAPPED");
      expect(t.box.appStartedDbNet.get("appweb")).toBe(true);
      expect(webState(t).dbNetworkPrior).toBe(false);
      await t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" });
      expect(t.box.appDbNetOff.has("appweb")).toBe(true);
      expect(webState(t).dbNetworkPrior).toBeUndefined();
    });
    it("an app already on it is left as it is, and nothing is taken back at the give-back", async () => {
      const t = withDb();
      t.box.mentions.add("appweb");
      const v = await swapOk(t);
      expect(t.box.events.some((e) => e.startsWith("app-dbnet:"))).toBe(false);
      await t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" });
      expect(t.box.appDbNetOff.has("appweb")).toBe(false);
    });
    it("an app that does not name the database is not put on it", async () => {
      const t = withDb();
      t.box.appDbNetOff.add("appweb");
      await swapOk(t);
      expect(t.box.appDbNetOff.has("appweb")).toBe(true);
    });
    it("an app that cannot take it (compose, swarm, its own --network) refuses the switch by name, before anything is stopped", async () => {
      const t = withDb();
      t.box.mentions.add("appweb");
      t.box.appDbNetOff.add("appweb");
      t.box.appNetsUnsettable.add("appweb");
      const p = await plan(t);
      const tested = await t.svc.test(ACTOR, p.id);
      expect(tested.coolifySide?.blockers).toContainEqual({ name: web.name, reason: "db_unreachable" });
      t.box.events.length = 0;
      await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_box_blocked", reason: "db_unreachable" } });
      expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
    });
    it("a write that is refused leaves nothing to take back and the switch is refused by name", async () => {
      const t = withDb();
      t.box.mentions.add("appweb");
      t.box.appDbNetOff.add("appweb");
      t.box.appDbNetRefused.add("appweb");
      const p = await plan(t);
      const tested = await t.svc.test(ACTOR, p.id);
      expect(webState(t).dbNetworkPrior).toBeUndefined();
      expect(tested.coolifySide?.blockers).toContainEqual({ name: web.name, reason: "db_unreachable" });
    });
  });
  it("an environment that cannot be read counts as talking to the database (never silently tested alongside)", async () => {
    const t = withDb();
    t.box.mentionsUnreadable.add("appweb");
    expect((await plan(t)).items.find((i) => i.itemRef === web.itemRef)).toMatchObject({ afterSwitch: true });
  });
  it("keeps a database it cannot take over, with the reason: another image, an engine nobody could check, a data volume Tugra does not declare, no container", async () => {
    const cases: Array<[Partial<BoxDb>, string]> = [
      [{ tugraImage: "postgres:17" }, "db_image_differs"],
      [{ engine: "CLICKHOUSE" }, "db_engine_unsupported"],
      [{ dataMount: "/somewhere/else", mounts: [{ type: "volume", source: "pguuid-data", dest: "/var/lib/postgresql/data", rw: true }] }, "db_volume_unmapped"],
      [{ mounts: [{ type: "bind", source: "/srv/pg", dest: "/var/lib/postgresql/data", rw: true }] }, "db_volume_unmapped"],
    ];
    for (const [db, issue] of cases) {
      const v = await plan(withDb({ db }));
      expect(dbItem(v)).toMatchObject({ skipped: true, issues: [issue] });
    }
    const gone = withDb();
    gone.box.ctrs.get(pg.ctrId)!.running = false;
    expect(dbItem(await plan(gone))).toMatchObject({ skipped: true, issues: ["container_absent"] });
  });
  it("a database whose container keeps restarting is left out by that name, and the app that uses it is not switched away from it", async () => {
    const t = withDb();
    t.box.ctrs.get(pg.ctrId)!.restarting = true;
    t.box.mentions.add("appweb");
    const p = await plan(t);
    expect(dbItem(p)).toMatchObject({ skipped: true, issues: ["container_restarting"] });
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers).toContainEqual({ name: web.name, reason: "db_left_out" });
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_box_blocked", reason: "db_left_out" } });
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true); // nothing was stopped
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("an app whose container keeps restarting is left out by that name, and its database is not taken from it", async () => {
    const t = withDb({ apps: [web, { ...data, volumes: [] }] });
    t.box.ctrs.get(data.ctrId)!.restarting = true;
    t.box.mentions.add(data.appId);
    const p = await plan(t);
    expect(p.items.find((i) => i.itemRef === data.itemRef)).toMatchObject({ skipped: true, issues: ["container_restarting"] });
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers.map((b) => b.reason)).toContain("uses_moved_db");
  });
  it("a database whose container is paused is left out by that name, and the app that uses it is not switched away from it", async () => {
    const t = withDb();
    t.box.ctrs.get(pg.ctrId)!.paused = true;
    t.box.mentions.add("appweb");
    const p = await plan(t);
    expect(dbItem(p)).toMatchObject({ skipped: true, issues: ["container_paused"] });
    await t.svc.test(ACTOR, p.id);
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_box_blocked", reason: "db_left_out" } });
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("a restarting container next to the running one is not a second candidate: the running one is taken", async () => {
    const t = withDb();
    t.box.ctrs.set(H("9"), { ...t.box.ctrs.get(pg.ctrId)!, name: "pguuid-old", restarting: true });
    t.box.dbs.push({ ...t.box.dbs[0], ctrId: H("9"), ctrName: "pguuid-old" });
    expect(dbItem(await plan(t)).skipped).toBeUndefined();
  });
  it("the image is compared the way docker spells it: the default registry and the implicit latest are the same image", async () => {
    expect(dbItem(await plan(withDb({ db: { image: "redis", tugraImage: "docker.io/library/redis:latest", engine: "REDIS", dataMount: "/data", itemRef: pg.itemRef } })))).not.toMatchObject({ skipped: true });
  });
  it("test aliases the volume to the Tugra database's own (no copy), reads what Coolify shows as the yardstick and starts nothing of Tugra's database", async () => {
    const t = withDb();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.aliases.get("tugra_dbv_db1")).toBe("pguuid-data");
    expect(t.box.tugraDbRunning.size).toBe(0);
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
    expect(t.rows.get(p.id)!.items as unknown[]).toBeDefined();
    const stored = (t.rows.get(p.id)!.items as Array<{ itemRef: string; state: string; dbBefore?: { rows: number } }>).find((i) => i.itemRef === pg.itemRef)!;
    expect(stored).toMatchObject({ state: "prepared", dbBefore: { rows: 42 } });
  });
  it("the yardstick of a database gets its own time budget (an exact count of a 30 GB table outlasts a 60 s host read)", async () => {
    const t = withDb();
    const seen: number[] = [];
    const exec = t.box.exec.bind(t.box);
    t.box.exec = (async (srv: string, script: string, ms?: number, opts?: unknown) => {
      if (script.includes("TUGRA_IP_DBFP")) seen.push(ms ?? 0);
      return exec(srv, script, ms, opts as never);
    }) as typeof t.box.exec;
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(seen.length).toBeGreaterThan(0);
    for (const ms of seen) expect(ms).toBeGreaterThanOrEqual(DB_FINGERPRINT_T);
  });
  it("a database whose rows cannot be read the way its engine is checked stays out: a switch nobody could verify would be a guess", async () => {
    const t = withDb();
    t.box.dbReadFails.add("db1");
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(dbItem(v)).toMatchObject({ skipped: true, issues: ["db_verify_failed"] });
  });
  it("the swap stops Coolify's containers first, starts Tugra's database on the same data, checks it against the yardstick, and only then starts the apps that depend on it", async () => {
    const t = withDb();
    t.box.mentions.add("appweb");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraRunning.has("appweb")).toBe(false); // not started before the switch
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    const at = (e: string) => t.box.events.indexOf(e);
    expect(at("coolify-ctr:stop:pguuid")).toBeGreaterThan(-1);
    expect(at("coolify-ctr:stop:pguuid")).toBeLessThan(at("tugra-db:start:db1"));
    expect(t.box.events.lastIndexOf("dbfp")).toBeGreaterThan(at("tugra-db:start:db1"));
    expect(at("tugra-db:start:db1")).toBeLessThan(at("tugra-app:start:appweb"));
    expect(t.box.tugraRunning.has("appweb")).toBe(true);
    expect(dbItem(v).verify).toEqual({ level: "counts", state: "ok" });
  });
  it("a database that was written to between the test and the swap still passes: the yardstick is read again at the swap, not at the test", async () => {
    const t = withDb();
    t.box.mentions.add("appweb");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.dbs[0].rows = 57; // the apps kept writing while the owner took time to approve
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(dbItem(v).verify).toEqual({ level: "counts", state: "ok" });
    const stored = (t.rows.get(p.id)!.items as Array<{ itemRef: string; dbBefore?: { rows: number } }>).find((i) => i.itemRef === pg.itemRef)!;
    expect(stored.dbBefore?.rows).toBe(57);
  });
  it("the apps that talk to the database go quiet, then the yardstick is read, then the database stops", async () => {
    const t = withDb();
    t.box.mentions.add("appweb");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.events.length = 0;
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    const at = (e: string) => t.box.events.indexOf(e);
    expect(at("coolify-ctr:stop:webuuid-20261125T101010")).toBeGreaterThan(-1);
    expect(at("coolify-ctr:stop:webuuid-20261125T101010")).toBeLessThan(at("dbfp"));
    expect(at("dbfp")).toBeLessThan(at("coolify-ctr:stop:pguuid"));
  });
  it("a baseline that cannot be read at the swap ends FAILED, and the quiet apps and the database run on Coolify again", async () => {
    const t = withDb();
    t.box.mentions.add("appweb");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.dbReadFails.add("db1");
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("database_verify_failed");
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
    expect(t.box.ctrs.get(web.ctrId)!.running).toBe(true);
    expect(t.box.tugraDbRunning.size).toBe(0);
    expect(t.box.events).not.toContain("coolify-ctr:stop:pguuid");
  });
  it("the takeover is verified only when the database was checked too, besides every domain's certificate", async () => {
    const t = withDb();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("VERIFIED");
    // a database that did not pass keeps it from being verified even when the domains are fine
    (t.rows.get(p.id)!.items as Array<{ itemRef: string; verify: { state: string } }>).find((i) => i.itemRef === pg.itemRef)!.verify.state = "failed";
    expect((await t.svc.verify(ACTOR, p.id)).status).toBe("SWAPPED");
  });
  it("a database that will not start on its data puts everything back: Coolify's containers run again, Tugra's database is stopped, FAILED with the reason", async () => {
    const t = withDb();
    t.box.failDbStart.add("db1");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("database_start_failed");
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
    expect(t.box.tugraDbRunning.size).toBe(0);
    expect(t.box.coolifyProxy.running).toBe(true);
    expect(t.box.tugraProxy.published).toBe(false);
  });
  it("a database that looks different after the switch is put back with its rows untouched: nothing is deleted, the verdict says failed", async () => {
    const t = withDb();
    t.box.dbDiffers.add("db1");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("database_rows_differ");
    expect(dbItem(v).verify).toEqual({ level: "counts", state: "failed", reason: "differs" });
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
    expect(t.box.tugraDbRunning.size).toBe(0);
    expect(t.box.scripts.some((s) => /docker\s+(rm|rmi|volume rm|system prune)\b/.test(ownRemovals(s)))).toBe(false);
  });
  describe("the login of a database is the one its data has", () => {
    it("a record that carries the login Coolify's container has is left as it is: same login, nothing written", async () => {
      const t = withDb();
      const p = await plan(t);
      const v = await t.svc.test(ACTOR, p.id);
      expect(dbItem(v)).toMatchObject({ login: { state: "same" } });
      expect(t.box.events.some((e) => e.startsWith("align:"))).toBe(false);
      expect(t.box.alignCalls).toHaveLength(1);
      expect(JSON.stringify(v)).not.toContain("pw-db1");
    });
    it("a record that carries another login (a fresh one a move of an older release made) is set to Coolify's before anything of Coolify's is stopped, and the apps are repaired with it", async () => {
      const t = withDb();
      t.box.dbRecord.set("db1", { username: "tugra", password: "fresh-pw-canary", database: "pguuid_slug" });
      const p = await plan(t);
      const v = await t.svc.test(ACTOR, p.id);
      expect(dbItem(v)).toMatchObject({ login: { state: "same" } });
      expect(dbItem(v).skipped).toBeUndefined();
      expect(t.box.events).toContain("align:db1");
      expect(t.box.events.indexOf("align:db1")).toBeLessThan(t.box.events.indexOf("dbfp"));
      expect(t.box.dbRecord.get("db1")).toEqual({ username: "app", password: "pw-db1", database: "appdb" });
      expect(t.box.alignCalls[0]).toEqual({ opId: "op1", databaseId: "db1" });
      expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
      // no value reaches the view, the stored items, the audit or the events
      const seen = JSON.stringify([v, t.rows.get(p.id), t.audit.log.mock.calls, t.box.events]);
      expect(seen).not.toMatch(/fresh-pw-canary|pw-db1/);
    });
    it("aligning again after a crash is the same call: it answers with the record already right and starts nothing", async () => {
      const t = withDb();
      t.box.dbRecord.set("db1", { username: "tugra", password: "fresh", database: "slug" });
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      const again = await plan(t);
      await t.svc.test(ACTOR, again.id);
      expect(t.box.events.filter((e) => e === "align:db1")).toHaveLength(1);
    });
    it("a login Coolify's container does not give is `unreadable`: the database stays out, by name, and the swap does not start for it", async () => {
      const t = withDb();
      t.box.dbLoginUnreadable.add("db1");
      const p = await plan(t);
      const v = await t.svc.test(ACTOR, p.id);
      expect(dbItem(v)).toMatchObject({ skipped: true, issues: ["db_login_unreadable"], login: { state: "unreadable" } });
      expect(t.box.alignCalls).toHaveLength(0);
    });
    it("a login that cannot be put on the record, or apps that still hold the old password, keep the database out: `unaligned`, nothing started", async () => {
      const a = withDb();
      a.box.failAlign.add("db1");
      expect(dbItem(await a.svc.test(ACTOR, (await plan(a)).id))).toMatchObject({ skipped: true, issues: ["db_login_unaligned"] });
      const b = withDb();
      b.box.staleApps.set("db1", 2);
      expect(dbItem(await b.svc.test(ACTOR, (await plan(b)).id))).toMatchObject({ skipped: true, issues: ["db_login_unaligned"] });
      expect(a.box.tugraDbRunning.size + b.box.tugraDbRunning.size).toBe(0);
    });
    it("the swap compares the logins again before it starts: a record that changed since the test is set to Coolify's again, and one that cannot be refuses the swap by name and stops nothing", async () => {
      const t = withDb();
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      t.box.dbRecord.set("db1", { username: "tugra", password: "someone-changed-it", database: "x" });
      t.box.failAlign.add("db1");
      await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_db_login", database: "main" } });
      expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
      expect(t.rows.get(p.id)!.status).toBe("TESTING");
      t.box.failAlign.delete("db1");
      const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
      expect(v.status).toBe("SWAPPED");
      expect(t.box.dbRecord.get("db1")).toEqual({ username: "app", password: "pw-db1", database: "appdb" });
      expect(t.box.events.indexOf("align:db1")).toBeLessThan(t.box.events.indexOf("coolify-ctr:stop:pguuid"));
    });
    it("a database that refuses its login after the start, one that never opens, and one whose rows differ are three different failures, each put back", async () => {
      const refused = withDb();
      refused.box.dbLoginRefused.add("db1");
      const p1 = await plan(refused);
      await refused.svc.test(ACTOR, p1.id);
      const v1 = await refused.svc.swap(ACTOR, p1.id, { confirm: "edge-box" });
      expect(v1.failureCode).toBe("database_login_failed");
      expect(dbItem(v1).verify).toEqual({ level: "counts", state: "failed", reason: "login_failed" });
      expect(refused.box.ctrs.get(pg.ctrId)!.running).toBe(true);
      const down = withDb();
      down.box.dbNotReady.add("db1");
      const p2 = await plan(down);
      await down.svc.test(ACTOR, p2.id);
      const v2 = await down.svc.swap(ACTOR, p2.id, { confirm: "edge-box" });
      expect(v2.failureCode).toBe("database_not_ready");
      expect(dbItem(v2).verify).toMatchObject({ reason: "not_ready" });
      expect(down.box.tugraDbRunning.size).toBe(0);
    });
  });
  describe("the database runs exactly what Coolify's container ran", () => {
    const redis = (o: Partial<BoxDb> = {}) => withDb({ db: { engine: "REDIS", image: "redis:7.2-alpine", dataMount: "/data", ...o } });
    const stored = (t: ReturnType<typeof build>, id: string) => (t.rows.get(id)!.items as Array<{ itemRef: string; spec?: unknown }>).find((i) => i.itemRef === pg.itemRef)!;

    it("test records Coolify's command (every flag), env and login on the Tugra database before anything is stopped, and says so per database", async () => {
      const t = redis();
      const p = await plan(t);
      const v = await t.svc.test(ACTOR, p.id);
      expect(dbItem(v)).toMatchObject({ spec: { state: "same" } });
      const spec = t.box.runSpecs.get("db1")!;
      expect(spec.exec?.cmd).toEqual(["redis-server", "--requirepass", "pw-db1", "--appendonly", "yes"]);
      expect(spec.env).toEqual(["REDIS_USERNAME=default", "REDIS_PASSWORD=pw-db1"]);
      expect(t.box.events.indexOf("spec:db1")).toBeLessThan(t.box.events.indexOf("dbfp"));
      expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
      // no value reaches the view, the stored items, the audit or the events
      expect(JSON.stringify([v, t.rows.get(p.id), t.audit.log.mock.calls, t.box.events])).not.toMatch(/pw-db1|requirepass/);
    });

    it("Postgres keeps its -c settings the same way", async () => {
      const t = withDb({ db: { coolifyCmd: ["postgres", "-c", "max_connections=300", "-c", "shared_buffers=512MB"] } });
      await t.svc.test(ACTOR, (await plan(t)).id);
      expect(t.box.runSpecs.get("db1")!.exec?.cmd).toEqual(["postgres", "-c", "max_connections=300", "-c", "shared_buffers=512MB"]);
    });

    it("a command Coolify's container cannot be read for keeps the database out, by name: nothing is started on the guess that Tugra's own command is the same", async () => {
      const t = redis();
      t.box.specUnreadable.add("db1");
      const v = await t.svc.test(ACTOR, (await plan(t)).id);
      expect(dbItem(v)).toMatchObject({ skipped: true, issues: ["db_spec_unreadable"], spec: { state: "unreadable" } });
      expect(t.box.tugraDbRunning.size).toBe(0);
    });

    it("a record that cannot be set to it, or would still run something else, keeps the database out and names the options that differ", async () => {
      const a = redis();
      a.box.specRefused.add("db1");
      expect(dbItem(await a.svc.test(ACTOR, (await plan(a)).id))).toMatchObject({ skipped: true, issues: ["db_spec_unaligned"], spec: { state: "differs" } });
      const b = redis();
      b.box.specDiffers.set("db1", ["--appendonly"]);
      expect(dbItem(await b.svc.test(ACTOR, (await plan(b)).id))).toMatchObject({ skipped: true, issues: ["db_spec_unaligned"], spec: { state: "differs", flags: ["--appendonly"] } });
    });

    it("the swap reads Coolify's command again before it starts: a flag changed since the test is carried, and one that cannot be refuses the swap by name and stops nothing", async () => {
      const t = redis();
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      t.box.dbs[0].coolifyCmd = ["redis-server", "--requirepass", "pw-db1", "--appendonly", "yes", "--maxmemory", "256mb"];
      t.box.specDiffers.set("db1", ["--maxmemory"]);
      await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_db_spec", database: "main", flags: "--maxmemory" } });
      expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
      expect(stored(t, p.id).spec).toMatchObject({ state: "differs", flags: ["--maxmemory"] });
      t.box.specDiffers.delete("db1");
      const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
      expect(v.status).toBe("SWAPPED");
      expect(t.box.runSpecs.get("db1")!.exec?.cmd).toContain("--maxmemory");
    });

    it("a Redis started without --appendonly on Coolify's data would load older data: it is caught as persistence_differs and everything is put back", async () => {
      // the world before this fix: the record carries no run spec, so Tugra's container runs its own command (no append-only file)
      const t = redis();
      t.box.alignDatabaseRunSpec = undefined as never;
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
      expect(v.status).toBe("FAILED");
      expect(v.failureCode).toBe("database_persistence_differs");
      expect(dbItem(v).verify).toEqual({ level: "alive", state: "failed", reason: "persistence_differs" });
      expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
      expect(t.box.tugraDbRunning.size).toBe(0);
    });

    it("Coolify's ulimits, capabilities and shm size are recorded and Tugra's running container is read back and compared with them: the same passes", async () => {
      const t = withDb({ db: { coolifyHost: { Ulimits: [{ Name: "nofile", Soft: 262144, Hard: 262144 }], CapAdd: ["SYS_NICE"], ShmSize: 268435456 } } });
      const v = await swapOk(t);
      expect(t.box.runSpecs.get("db1")!.host).toMatchObject({ ulimits: [{ name: "nofile", soft: 262144, hard: 262144 }], capAdd: ["SYS_NICE"], shmSize: 268435456 });
      expect(v.status).toBe("SWAPPED");
      expect(dbItem(v)).toMatchObject({ spec: { state: "same" }, verify: { state: "ok" } });
    });

    it("a container that comes up without what Coolify's had (a ulimit the daemon dropped) is caught before any data is judged, named, and everything is put back", async () => {
      const t = withDb({ db: { coolifyHost: { Ulimits: [{ Name: "nofile", Soft: 262144, Hard: 262144 }] } } });
      t.box.tugraHostDrift.set("db1", {});
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
      expect(v.status).toBe("FAILED");
      expect(v.failureCode).toBe("database_runtime_differs");
      expect(dbItem(v)).toMatchObject({ spec: { state: "differs", flags: ["ulimit:nofile"] }, verify: { state: "failed", reason: "runtime_differs" } });
      expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
      expect(t.box.tugraDbRunning.size).toBe(0);
    });

    it("a setting Tugra's container cannot be given (a namespace shared with the host) keeps the database out by name and nothing is recorded", async () => {
      const u = withDb({ db: { coolifyHost: { PidMode: "host" } } });
      const v = await u.svc.test(ACTOR, (await plan(u)).id);
      expect(dbItem(v)).toMatchObject({ skipped: true, issues: ["db_spec_unaligned"], spec: { state: "differs", flags: ["pid"] } });
      expect(u.box.runSpecs.has("db1")).toBe(false);
    });

    it("with the run spec the same Redis passes: the append-only file is on, the keys are all there", async () => {
      const t = redis();
      const v = await swapOk(t);
      expect(v.status).toBe("SWAPPED");
      expect(dbItem(v).verify).toEqual({ level: "alive", state: "ok" });
    });

    it("keys that never expire missing after the start (an older snapshot was loaded) fail as rows differ, never pass", async () => {
      const t = redis();
      t.box.redisLoses.add("db1");
      const v = await swapOk(t);
      expect(v.status).toBe("FAILED");
      expect(v.failureCode).toBe("database_rows_differ");
      expect(dbItem(v).verify).toMatchObject({ reason: "differs" });
    });

    it("the retry after a put-back records the spec again on the new plan and passes: nothing else is needed", async () => {
      const t = redis();
      t.box.redisLoses.add("db1");
      const first = await swapOk(t);
      expect(first.status).toBe("FAILED");
      expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
      t.box.redisLoses.delete("db1");
      const again = await swapOk(t);
      expect(again.status).toBe("SWAPPED");
      expect(t.box.specCalls.length).toBeGreaterThanOrEqual(3);
    });
  });
  it("give back restores Coolify's database container with its recorded restart policy and stops Tugra's", async () => {
    const t = withDb({ db: { restart: "always" } });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.ctrs.get(pg.ctrId)).toMatchObject({ running: false, restart: "no" });
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.ctrs.get(pg.ctrId)).toMatchObject({ running: true, restart: "always" });
    expect(t.box.tugraDbRunning.size).toBe(0);
    expect(t.box.events.indexOf("tugra-db:stop:db1")).toBeLessThan(t.box.events.lastIndexOf("coolify-ctr:start:pguuid"));
  });
  it("Tugra's database stopping is proven before Coolify's container starts: a stop that cannot be proven leaves the give-back FAILED and Coolify's container stopped", async () => {
    const t = withDb();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    t.box.stopDatabase = async () => {
      throw new Error("database still running");
    };
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("give_back_failed");
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(false); // never two containers on one data directory
  });
  it("the swap gate counts the database as prepared and an after-switch app as not needing a test", async () => {
    const t = withDb();
    t.box.mentions.add("appweb");
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.failureCode).toBeNull();
    const web1 = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(web1.domains[0].tempCheck).toBe("pending"); // never tested alongside
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).resolves.toMatchObject({ status: "SWAPPED" });
  });
});


describe("a guided run's rebuild choice", () => {
  const prepare = (t: ReturnType<typeof build>, rebuild?: string[]) => t.svc.runPrepare(ACTOR, { runId: "run1", serverId: "srv1", opId: "op1", ...(rebuild ? { rebuild } : {}) });

  it("the run's list decides which apps are built with Tugra and verified; the rest reuse Coolify's image", async () => {
    const t = build();
    const st = await prepare(t, ["app:s1:webuuid"]);
    expect(st.items.map((i) => [i.itemRef, i.buildMode])).toEqual([
      ["app:s1:webuuid", "rebuild-verify"],
      ["app:s1:dbuuid", "reuse-image"],
    ]);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.plan", meta: expect.objectContaining({ runId: "run1", rebuild: 1 }) }));
  });
  it("no list (the default) builds nothing", async () => {
    const t = build();
    const st = await prepare(t);
    expect(st.items.every((i) => i.buildMode === "reuse-image")).toBe(true);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.plan", meta: expect.objectContaining({ rebuild: 0 }) }));
  });
  it("an app that shares writable data keeps Coolify's image in a run, marked, instead of failing the run; the standalone takeover still refuses it", async () => {
    const t = build();
    const st = await prepare(t, ["app:s1:dbuuid", "app:s1:webuuid"]);
    const byRef = Object.fromEntries(st.items.map((i) => [i.itemRef, i]));
    expect(byRef["app:s1:dbuuid"]).toMatchObject({ buildMode: "reuse-image", exclusive: true, rebuildDeclined: true });
    expect(byRef["app:s1:webuuid"].buildMode).toBe("rebuild-verify");
    expect(byRef["app:s1:webuuid"].rebuildDeclined).toBeUndefined();
    await expect(plan(build(), ["app:s1:dbuuid"])).rejects.toMatchObject({ response: { code: "takeover_rebuild_needs_side_by_side" } });
  });
  it("an app the op does not have is still refused by name", async () => {
    await expect(prepare(build(), ["app:s1:ghost"])).rejects.toMatchObject({ response: { code: "takeover_unknown_item" } });
  });
  it("the run view says, per app, what was chosen and what happened: names, refs, states and codes only", async () => {
    const t = build();
    await prepare(t, ["app:s1:webuuid", "app:s1:dbuuid"]);
    const v = await t.svc.runView(ACTOR, "run1");
    expect(v.status).toBe("TESTING");
    expect(v.items.map((i) => [i.itemRef, i.buildMode, i.rebuildDeclined ?? false])).toEqual([
      ["app:s1:webuuid", "rebuild-verify", false],
      ["app:s1:dbuuid", "reuse-image", true],
    ]);
    expect(Object.keys(v).sort()).toEqual(["coolifySide", "failureCode", "id", "items", "pending", "phase", "status", "verified"]);
    expect(JSON.stringify(v)).not.toMatch(/sha256|tugra_app|[0-9a-f]{64}|"restart"|"image"|bindBefore|proxy/);
  });
  it("the run view is for the team's owner and admin; another team's member sees nothing, and a run with no takeover is a 404", async () => {
    const t = build();
    await prepare(t, []);
    t.access.teamRole.mockResolvedValueOnce(Role.ADMIN);
    await expect(t.svc.runView("u2", "run1")).resolves.toMatchObject({ status: "TESTING" });
    t.access.teamRole.mockResolvedValueOnce(null);
    await expect(t.svc.runView("u3", "run1")).rejects.toBeInstanceOf(NotFoundException);
    await expect(t.svc.runView(ACTOR, "run-none")).rejects.toBeInstanceOf(NotFoundException);
  });
});


// ───────────────────────────── lifecycle: give back after cleanup, interruption, run ownership, port watch ─────────────────────────────

describe("give back after Coolify's leftovers were cleaned up", () => {
  it("the hub refuses it with a clear code before anything is stopped, and a run's undo is refused the same way", async () => {
    const t = build();
    const v = await swapOk(t);
    t.rows.get(v.id)!.giveBackAvailable = false; // what the cleanup writes
    const before = t.box.events.length;
    await expect(t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_cleaned" } });
    expect(t.box.events.slice(before)).toEqual([]); // Tugra's copies are still running, nothing was stopped
    expect(t.box.stoppedApps).toEqual([]);
    expect(t.rows.get(v.id)!.status).toBe("SWAPPED");
    t.rows.get(v.id)!.runId = "run1";
    await expect(t.svc.runGiveBack(ACTOR, "run1")).rejects.toMatchObject({ response: { code: "takeover_cleaned" } });
    expect(t.box.stoppedApps).toEqual([]);
  });
  it("Coolify's containers are checked to still exist BEFORE Tugra's copies are stopped: if they are gone Tugra keeps serving", async () => {
    const t = build();
    const v = await swapOk(t);
    t.box.ctrs.delete(data.ctrId); // removed behind the hub's back (a manual prune)
    const r = await t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" });
    expect(r.status).toBe("FAILED");
    expect(r.failureCode).toBe("give_back_failed");
    expect(t.box.stoppedApps).toEqual([]); // Tugra's copy of the app that shares data was not stopped
    expect(t.box.tugraRunning.has(data.appId)).toBe(true);
  });
});

describe("the restart policy Coolify gave a container is the one Tugra's copy runs with", () => {
  it("an app that Coolify ran with `always` is started with `always`, one with the default keeps the default", async () => {
    const t = build({ apps: [{ ...data, restart: "always" }] });
    await swapOk(t);
    expect(t.box.restartPolicies.get(data.appId)).toBe("always");
    const d = build();
    await swapOk(d);
    expect(d.box.restartPolicies.get(data.appId)).toBe("unless-stopped"); // Tugra stores no override for its own default
  });
  it("a refusal of the setting never stops the swap", async () => {
    const t = build({ apps: [{ ...data, restart: "no" }] });
    t.box.setRestartPolicy = async () => {
      throw new Error("refused");
    };
    const v = await swapOk(t);
    expect(v.status).toBe("SWAPPED");
  });
});

describe("an interrupted swap or give-back", () => {
  it("an error inside the swap reverses by itself: FAILED swap_error with Coolify running again, not SWAPPING with Coolify stopped", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    // the agent drops after Coolify's database-owning app was stopped and Tugra's copy started
    const real = t.box.startProxy.bind(t.box);
    let boom = true;
    t.box.runAdopted = async (...a: Parameters<Box["runAdopted"]>) => {
      if (boom && a[1] === data.appId) {
        boom = false;
        throw new Error("agent disconnected");
      }
      return Box.prototype.runAdopted.apply(t.box, a);
    };
    void real;
    const r = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(r.status).toBe("FAILED");
    expect(r.failureCode).toBe("swap_error");
    expect(t.box.ctrs.get(data.ctrId)!.running).toBe(true); // Coolify's container runs again
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("a refusal before anything changed (the gate) is still thrown as it was and leaves the takeover TESTING", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "wrong" })).rejects.toBeInstanceOf(BadRequestException);
    expect(t.rows.get(p.id)!.status).toBe("TESTING");
  });
  it("a give-back the hub restarted in the middle of can be pressed again (GIVING_BACK, nothing running in this process)", async () => {
    const t = build();
    const v = await swapOk(t);
    t.rows.get(v.id)!.status = "GIVING_BACK";
    const r = await t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" });
    expect(r.status).toBe("GIVEN_BACK");
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("a give-back that is really running is still refused as busy: it never runs twice", async () => {
    const t = build();
    const v = await swapOk(t);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const stop = t.box.stopApp.bind(t.box);
    t.box.stopApp = async (...a: Parameters<Box["stopApp"]>) => {
      await gate;
      return stop(...a);
    };
    const first = t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" });
    await new Promise((r) => setImmediate(r));
    await expect(t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" })).rejects.toMatchObject({ message: "takeover_busy" });
    release();
    await expect(first).resolves.toMatchObject({ status: "GIVEN_BACK" });
  });
  it("an error that escapes the give-back does not leave GIVING_BACK behind: it ends FAILED so it can be pressed again", async () => {
    const t = build();
    const v = await swapOk(t);
    const orig = t.prisma.coolifyTakeover.findUnique.getMockImplementation()!;
    let n = 0;
    // the first read is the action's own; the second is the undo's, which the database refuses once
    t.prisma.coolifyTakeover.findUnique.mockImplementation(async (a: { where: { id: string } }) => {
      n += 1;
      if (n === 2) throw new Error("db hiccup");
      return orig(a);
    });
    const r = await t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" });
    expect(r).toMatchObject({ status: "FAILED", failureCode: "give_back_failed" });
    t.prisma.coolifyTakeover.findUnique.mockImplementation(orig);
    await expect(t.svc.giveBack(ACTOR, v.id, { confirm: "edge-box" })).resolves.toMatchObject({ status: "GIVEN_BACK" });
  });
  it("at boot, a row left in SWAPPING or GIVING_BACK by a process that is gone ends FAILED so it can be given back; other rows are left alone", async () => {
    const t = build();
    const a = await swapOk(t);
    t.rows.get(a.id)!.status = "SWAPPING";
    (t.rows.get(a.id) as { phase?: unknown }).phase = "switching";
    const b = build();
    const bv = await swapOk(b);
    b.rows.get(bv.id)!.status = "GIVING_BACK";
    expect(await t.svc.recoverInterrupted()).toBe(1);
    // the sub-step the gone process was in is cleared: a FAILED takeover never reads "Now: switching"
    expect(t.rows.get(a.id)).toMatchObject({ status: "FAILED", failureCode: "swap_interrupted", phase: null });
    expect(await b.svc.recoverInterrupted()).toBe(1);
    expect(b.rows.get(bv.id)).toMatchObject({ status: "FAILED", failureCode: "give_back_failed" });
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.recover", meta: { from: "SWAPPING", failure: "swap_interrupted" } }));
    // and from FAILED the owner can give back: Coolify runs again
    const r = await t.svc.giveBack(ACTOR, a.id, { confirm: "edge-box" });
    expect(r.status).toBe("GIVEN_BACK");
    expect(t.box.coolifyProxy.running).toBe(true);
    // nothing in a healthy state is touched
    const c = build();
    await swapOk(c);
    expect(await c.svc.recoverInterrupted()).toBe(0);
  });
});

describe("a takeover a live guided run drives", () => {
  it("the standalone test, swap, verify and give-back refuse it (409 takeover_owned_by_run); the run's own calls still work", async () => {
    const t = build();
    t.box.liveRuns.add("run1");
    const st = await t.svc.runPrepare(ACTOR, { runId: "run1", serverId: "srv1", opId: "op1" });
    expect(st.status).toBe("TESTING");
    for (const call of [() => t.svc.test(ACTOR, st.id), () => t.svc.swap(ACTOR, st.id, { confirm: "edge-box" }), () => t.svc.verify(ACTOR, st.id), () => t.svc.giveBack(ACTOR, st.id, { confirm: "edge-box" })]) {
      await expect(call()).rejects.toMatchObject({ response: { code: "takeover_owned_by_run", runId: "run1" } });
    }
    expect(t.rows.get(st.id)!.status).toBe("TESTING");
    expect(t.box.events.filter((e) => e.startsWith("coolify-proxy"))).toEqual([]);
    expect((await t.svc.runSwap(ACTOR, "run1")).status).toBe("SWAPPED");
  });
  it("the view says which run drives it while the run is live, and nothing once the run ended: then the standalone screen is the owner's", async () => {
    const t = build();
    t.box.liveRuns.add("run1");
    const st = await t.svc.runPrepare(ACTOR, { runId: "run1", serverId: "srv1", opId: "op1" });
    expect((await t.svc.list(ACTOR, "srv1"))[0].runId).toBe("run1");
    t.box.liveRuns.delete("run1");
    expect((await t.svc.list(ACTOR, "srv1"))[0].runId).toBeNull();
    // an ended run's takeover can be given back standalone
    await t.svc.runSwap(ACTOR, "run1");
    const r = await t.svc.giveBack(ACTOR, st.id, { confirm: "edge-box" });
    expect(r.status).toBe("GIVEN_BACK");
  });
});

describe("the ports are watched after the swap", () => {
  it("verify says swap_lost (and the takeover is not VERIFIED) when Coolify's proxy runs again; once it is stopped again the next pass passes", async () => {
    const t = build();
    const v = await swapOk(t);
    await t.svc.verify(ACTOR, v.id); // certificates are issued
    expect(t.rows.get(v.id)!.status).toBe("VERIFIED");
    t.box.coolifyProxy.running = true; // Coolify (or someone) started its proxy again
    const lost = await t.svc.verify(ACTOR, v.id);
    expect(lost.status).toBe("SWAPPED");
    expect(lost.failureCode).toBe("swap_lost");
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.verify", meta: expect.objectContaining({ failure: "swap_lost", coolifyProxyRunning: true }) }));
    t.box.coolifyProxy.running = false;
    const back = await t.svc.verify(ACTOR, v.id);
    expect(back.status).toBe("VERIFIED");
    expect(back.failureCode).toBeNull();
  });
  it("also when Tugra's proxy lost the ports", async () => {
    const t = build();
    const v = await swapOk(t);
    t.box.tugraProxy = { state: "running", published: false };
    expect((await t.svc.verify(ACTOR, v.id)).failureCode).toBe("swap_lost");
  });
  it("the timer watches a VERIFIED takeover that can still be given back, and stays quiet while the ports are Tugra's", async () => {
    const t = build();
    const v = await swapOk(t);
    await t.svc.verify(ACTOR, v.id);
    await t.svc.sweepFallbacks();
    expect(t.rows.get(v.id)!.status).toBe("VERIFIED");
    t.box.coolifyProxy.running = true;
    await t.svc.sweepFallbacks();
    expect(t.rows.get(v.id)).toMatchObject({ status: "SWAPPED", failureCode: "swap_lost" });
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ meta: expect.objectContaining({ failure: "swap_lost", auto: true }) }));
  });
});

describe("an answer is credited only while Tugra's proxy is seen holding the ports", () => {
  it("Tugra loses :443 during the check right after the switch and Coolify's proxy serves the same page: nothing is credited and the takeover says swap_lost", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const exec = t.box.exec.bind(t.box);
    let flipped = false;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      if (!flipped && c.includes("TUGRA_IP_PROBE") && c.includes("IP=127.0.0.1")) {
        flipped = true;
        t.box.coolifyProxy.running = true; // Coolify takes the ports back, and answers the same page Coolify always did
        t.box.tugraProxy = { state: "running", published: false };
      }
      return exec(s, c, ...rest);
    };
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.failureCode).toBe("swap_lost");
    expect((await runState(t, p.id)).verified).toBe(false);
    for (const d of v.items.flatMap((i) => i.domains)) expect(d.finalCheck).toBe("pending");
  });
  it("a box whose proxies cannot be read proves nothing: a verify pass credits no domain", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.booting.set("appdb", 40);
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    t.box.booting.delete("appdb");
    const exec = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, c: string, ...rest: never[]) => (c.includes("TUGRA_SWAP_STATUS_END") ? { exitCode: 0, output: "garbage" } : exec(s, c, ...rest));
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.items.find((i) => i.itemRef === data.itemRef)?.domains[0].finalCheck).toBe("pending");
    expect(v.failureCode ?? null).toBeNull(); // not a loss either: not proven
  });
  it("a SWAPPED row whose domains all passed and whose certificates are done is not verified once the proxies cannot be read: the invalidation is written down", async () => {
    const t = build();
    const v = await swapOk(t);
    await t.svc.verify(ACTOR, v.id);
    t.rows.get(v.id)!.status = "SWAPPED"; // the shape the guided run reads: switched, every domain passed, every certificate done
    expect((await runState(t, v.id)).verified).toBe(true);
    const exec = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, c: string, ...rest: never[]) => (c.includes("TUGRA_SWAP_STATUS_END") ? { exitCode: 0, output: "garbage" } : exec(s, c, ...rest));
    await t.svc.verify(ACTOR, v.id);
    expect((await runState(t, v.id)).verified).toBe(false);
    const saved = (t.rows.get(v.id)!.items as Array<{ domains: Array<{ finalCheck: string }> }>).flatMap((i) => i.domains);
    expect(saved.every((d) => d.finalCheck === "pending")).toBe(true);
  });
  it("a takeover swapped before routes were told apart, with two paths on one hostname, is not credited and says why", async () => {
    const t = build();
    const v = await swapOk(t);
    const row = t.rows.get(v.id)!;
    const items = row.items as Array<{ domains: Array<{ host: string; path?: string; finalCheck: string }> }>;
    items[1].domains[0].host = items[0].domains[0].host; // the older hub let both routes through, on the one look it made of the hostname
    items[0].domains[0].path = "/shop";
    row.status = "SWAPPED";
    row.failureCode = null;
    const after = await t.svc.verify(ACTOR, v.id);
    expect(after.failureCode).toBe("route_ambiguous");
    expect((await runState(t, v.id)).verified).toBe(false);
    expect((t.rows.get(v.id)!.items as typeof items).flatMap((i) => i.domains).every((d) => d.finalCheck === "pending")).toBe(true);
  });
  it("a VERIFIED row whose checks are taken back by an unreadable proxy is SWAPPED again, so the run asks for the verification and the timer makes it", async () => {
    const t = build();
    const v = await swapOk(t);
    await t.svc.verify(ACTOR, v.id);
    expect(t.rows.get(v.id)!.status).toBe("VERIFIED");
    const exec = t.box.exec.bind(t.box);
    let unreadable = true;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => (unreadable && c.includes("TUGRA_SWAP_STATUS_END") ? { exitCode: 0, output: "garbage" } : exec(s, c, ...rest));
    await t.svc.sweepFallbacks();
    await t.svc.verify(ACTOR, v.id);
    expect(t.rows.get(v.id)!.status).toBe("SWAPPED");
    unreadable = false;
    await t.svc.sweepFallbacks(); // the timer works on a SWAPPED row again and makes the verification
    expect(t.rows.get(v.id)!.status).toBe("VERIFIED");
  });
  it("a takeover swapped before every routed domain was read first has no reading to compare an app with: it says so and does not complete", async () => {
    const t = build();
    const v = await swapOk(t);
    const row = t.rows.get(v.id)!;
    (row.items as Array<{ baseline: Record<string, unknown> }>)[1].baseline = {};
    row.status = "SWAPPED";
    row.failureCode = null;
    const after = await t.svc.verify(ACTOR, v.id);
    expect(after.failureCode).toBe("baseline_missing");
    expect((await runState(t, v.id)).verified).toBe(false);
  });
  it("the check after the switch goes on from what it settled: a fleet whose probes outlast one pass is verified pass by pass", async () => {
    const t = build({ apps: fleetApps(25) });
    const p = await plan(t);
    const exec = t.box.exec.bind(t.box);
    // dark probes are quick; once Tugra owns the ports every command of 10 hosts takes 25 s and is stopped at the limit it was given
    t.box.exec = async (s: string, c: string, timeoutMs?: number, ...rest: never[]) => {
      if (!c.includes("TUGRA_IP_PROBE")) return exec(s, c, timeoutMs as never, ...rest);
      const cost = t.box.tugraProxy.published ? 25_000 : 3_000;
      if (timeoutMs !== undefined && cost > timeoutMs) {
        t.box.clock = new Date(t.box.clock.getTime() + timeoutMs);
        return { exitCode: 124, output: "" };
      }
      t.box.clock = new Date(t.box.clock.getTime() + cost);
      return exec(s, c, timeoutMs as never, ...rest);
    };
    await t.svc.test(ACTOR, p.id);
    expect((await runState(t, p.id)).gate).toEqual({ ok: true });
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    const okCount = (x: typeof v) => x.items.flatMap((i) => i.domains).filter((d) => d.finalCheck === "ok").length;
    expect(okCount(v)).toBeGreaterThan(0);
    expect(okCount(v)).toBeLessThan(25); // one pass does not cover the fleet
    let passes = 0;
    let cur = v;
    while (okCount(cur) < 25 && passes < 5) {
      cur = await t.svc.verify(ACTOR, p.id);
      passes += 1;
    }
    expect(okCount(cur)).toBe(25);
    expect(passes).toBeLessThanOrEqual(3);
  });
  it("ports found lost throw away what a partial pass credited: after they are regained every domain is looked at again, none is skipped on an old pass", async () => {
    const t = build({ apps: fleetApps(25) });
    const p = await plan(t);
    const exec = t.box.exec.bind(t.box);
    let probed: string[] = [];
    t.box.exec = async (s: string, c: string, timeoutMs?: number, ...rest: never[]) => {
      if (!c.includes("TUGRA_IP_PROBE")) return exec(s, c, timeoutMs as never, ...rest);
      if (c.includes("IP=127.0.0.1")) probed.push(c);
      const cost = t.box.tugraProxy.published ? 25_000 : 3_000;
      if (timeoutMs !== undefined && cost > timeoutMs) {
        t.box.clock = new Date(t.box.clock.getTime() + timeoutMs);
        return { exitCode: 124, output: "" };
      }
      t.box.clock = new Date(t.box.clock.getTime() + cost);
      return exec(s, c, timeoutMs as never, ...rest);
    };
    await t.svc.test(ACTOR, p.id);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    const doms = (x: typeof v) => x.items.flatMap((i) => i.domains);
    const credited = doms(v).filter((d) => d.finalCheck === "ok").map((d) => d.host);
    expect(credited.length).toBeGreaterThan(0);
    expect(credited.length).toBeLessThan(25); // a partial pass: some credited, the rest still pending
    expect((t.rows.get(p.id)!.rollback as { finalPartial?: boolean }).finalPartial).toBe(true);

    t.box.coolifyProxy.running = true; // Coolify takes the ports back: the verify pass finds it and returns
    const lost = await t.svc.verify(ACTOR, p.id);
    expect(lost.failureCode).toBe("swap_lost");
    const stored = (t.rows.get(p.id)!.items as Array<{ domains: Array<{ finalCheck: string; finalPassedAt?: string }> }>).flatMap((i) => i.domains);
    expect(stored.every((d) => d.finalCheck === "pending")).toBe(true); // back to pending, not the old verdicts
    expect(stored.some((d) => d.finalPassedAt !== undefined)).toBe(false);
    expect((t.rows.get(p.id)!.rollback as { finalPartial?: boolean }).finalPartial).toBeFalsy(); // and no continuation marker

    t.box.coolifyProxy.running = false; // regained: a domain that was credited before must be probed again
    probed = [];
    await t.svc.verify(ACTOR, p.id);
    expect(credited.some((h) => probed.some((c) => c.includes(h)))).toBe(true);
  });
  it("a takeover whose ports were found lost is not verified, whatever its domains passed before", async () => {
    const t = build();
    const v = await swapOk(t);
    await t.svc.verify(ACTOR, v.id);
    expect(t.rows.get(v.id)!.status).toBe("VERIFIED");
    t.box.coolifyProxy.running = true;
    const lost = await t.svc.verify(ACTOR, v.id);
    expect(lost.failureCode).toBe("swap_lost");
    expect((await runState(t, v.id)).verified).toBe(false);
  });
});

describe("an answer that came while the ports changed hands is not kept", () => {
  it("Coolify takes :443 back during the check of a verify pass: nothing of that pass is credited, the takeover says swap_lost", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.booting.set("appdb", 40);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.items.find((i) => i.itemRef === data.itemRef)?.domains[0].finalCheck).toBe("pending");
    t.box.booting.delete("appdb");
    const exec = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      const r = await exec(s, c, ...rest);
      if (c.includes("TUGRA_IP_PROBE") && c.includes("IP=127.0.0.1")) t.box.coolifyProxy.running = true; // during the pause of the retry
      return r;
    };
    const lost = await t.svc.verify(ACTOR, p.id);
    expect(lost.failureCode).toBe("swap_lost");
    expect(lost.items.find((i) => i.itemRef === data.itemRef)?.domains[0].finalCheck).toBe("pending");
  });
});

describe("what the view says after a put-back", () => {
  it("a swap that failed and reversed itself is reversed: the screen never offers a Test the hub refuses", async () => {
    const t = build();
    t.box.failProxyStop = true;
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const r = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(r.status).toBe("FAILED");
    expect(r.reversed).toBe(true);
    await expect(t.svc.test(ACTOR, p.id)).rejects.toMatchObject({ message: "takeover_plan_again" });
    expect((await plan(t)).reversed).toBe(false);
  });
});

describe("the exact image the source runs is kept in the records (digest and version label read from the container)", () => {
  const D1 = `sha256:${"1".repeat(64)}`;
  const D2 = `sha256:${"2".repeat(64)}`;

  it("an app: the digest and version label the host reports are handed to the world after the image was adopted, with the image as Coolify runs it", async () => {
    const t = build({ apps: [{ ...web, image: "ghcr.io/example/web:latest", repoDigests: [`ghcr.io/example/web@${D1}`], version: "2.4.1" }] });
    const p = await plan(t);
    expect(t.box.exactPins).toEqual([]); // reading changes nothing
    await t.svc.test(ACTOR, p.id);
    expect(t.box.exactPins).toEqual([{ kind: "app", id: "appweb", image: "ghcr.io/example/web:latest", repoDigests: [`ghcr.io/example/web@${D1}`], version: "2.4.1" }]);
    expect(t.box.events.indexOf("tag:tugra_appweb:dep1")).toBeLessThan(t.box.events.indexOf("exact:app:appweb"));
    const stored = JSON.stringify([...t.rows.values()][0].items);
    expect(stored).toContain(D1); // the recorded container keeps what the host reported
  });

  it("a host that reports no digest and no label (an older script, a locally built image) still takes over: the image id gets Tugra's own local tag and the record is written with it", async () => {
    const t = build({ apps: [web] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.status).toBe("TESTING");
    expect(t.box.exactPins).toEqual([{ kind: "app", id: "appweb", image: "webuuid:aaa111", local: `localhost/tugra-exact/app-appweb:${"e".repeat(12)}` }]);
    expect(v.items[0].exactImage).toEqual({ via: "local" });
  });

  it("a world that cannot pin at all, and a host that reported nothing, never stop the takeover (nothing is guessed)", async () => {
    const old = build({ apps: [web] });
    (old.box as unknown as { pinExact?: unknown }).pinExact = undefined;
    expect((await old.svc.test(ACTOR, (await plan(old)).id)).status).toBe("TESTING");
    const unknown = build({ apps: [{ ...web, repoDigests: [`webuuid@${D1}`] }] });
    unknown.box.exactAnswer = "unknown";
    const v = await unknown.svc.test(ACTOR, (await plan(unknown)).id);
    expect(v.status).toBe("TESTING");
    expect(v.items[0].skipped).toBeUndefined();
  });

  it("an app whose exact image cannot be written is left on Coolify: nothing is aliased or started, the other apps go on", async () => {
    const t = build({ apps: [{ ...web, repoDigests: [`webuuid@${D1}`] }, data] });
    t.box.failExactPin = true;
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(v.items.map((i) => ({ skipped: i.skipped, issues: i.issues }))).toEqual([
      { skipped: true, issues: ["prepare_failed"] },
      { skipped: true, issues: ["prepare_failed"] },
    ]);
    expect(t.box.events.filter((e) => e.startsWith("tugra-app:start") || e.startsWith("alias:"))).toEqual([]);
  });

  it("a record that refuses the image the host reported (another repository, a started database) skips the item before any start", async () => {
    const t = build({ apps: [{ ...web, repoDigests: [`webuuid@${D1}`] }] });
    t.box.exactAnswer = "refused";
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(v.items[0]).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
    expect(t.box.events.some((e) => e.startsWith("tugra-app:start"))).toBe(false);
  });

  it("a database whose exact image cannot be written is never prepared, so it is never started on the stock image", async () => {
    const t = withDb({ db: { repoDigests: [`postgres@${D2}`] } });
    t.box.exactAnswer = "refused";
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(dbItem(v)).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
    expect(t.box.events.some((e) => e.startsWith("tugra-db:start") || e.startsWith("alias:"))).toBe(false);
    const down = withDb({ db: { repoDigests: [`postgres@${D2}`] } });
    down.box.failExactPin = true;
    expect(dbItem(await down.svc.test(ACTOR, (await plan(down)).id))).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
  });

  it("prepare writes the exact image first: for an app, a database and a stack the pin comes before every alias and every start", async () => {
    const t = withDb({ db: { repoDigests: [`postgres@${D2}`] } });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const ev = t.box.events;
    const firstWork = ev.findIndex((e) => e.startsWith("alias:") || e.startsWith("tugra-app:start") || e.startsWith("tugra-db:start") || e.startsWith("dbfp"));
    expect(ev.indexOf("exact:database:db1")).toBeGreaterThanOrEqual(0);
    expect(ev.indexOf("exact:database:db1")).toBeLessThan(ev.findIndex((e) => e === "dbfp"));
    expect(ev.indexOf("exact:app:appweb")).toBeLessThan(ev.findIndex((e) => e.startsWith("tugra-app:start")));
    expect(firstWork === -1 || ev.indexOf("exact:app:appweb") < firstWork || ev.indexOf("exact:database:db1") < firstWork).toBe(true);
  });

  it("a database whose record is pinned to the exact image (postgres:16-alpine@sha256:...) is still the image Coolify's container runs", async () => {
    const t = withDb({ db: { tugraImage: `postgres:16-alpine@${D2}`, repoDigests: [`postgres@${D2}`] } });
    expect(dbItem(await plan(t))).toMatchObject({ kind: "database" });
    expect(dbItem(await plan(t)).skipped).toBeUndefined();
    const other = withDb({ db: { tugraImage: `postgres:17-alpine@${D2}` } });
    expect(dbItem(await plan(other))).toMatchObject({ skipped: true, issues: ["db_image_differs"] });
  });

  it("a database is handed its digest before it is prepared", async () => {
    const t = withDb({ db: { repoDigests: [`postgres@${D2}`], version: "16.4" } });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.exactPins).toContainEqual({ kind: "database", id: "db1", image: "postgres:16-alpine", repoDigests: [`postgres@${D2}`], version: "16.4" });
  });
});

describe("settings carried onto an import made before this release", () => {
  const ids = { runId: "run1", serverId: "srv1", opId: "op1" };

  it("an up-to-date import is prepared as before, and the carry is asked once per prepare", async () => {
    const t = build();
    const st = await t.svc.runPrepare(ACTOR, ids);
    expect(st.status).toBe("TESTING");
    expect(t.box.carryCalls).toEqual([{ runId: "run1", opId: "op1" }]);
  });

  it("a carry that was done is not a refusal", async () => {
    const t = build();
    t.box.carry = { state: "carried" };
    await expect(t.svc.runPrepare(ACTOR, ids)).resolves.toMatchObject({ status: "TESTING" });
  });

  it.each(["session", "consent", "source", "blocked", "failed"] as const)("%s: the run is refused before anything is planned or stopped, naming the apps", async (state) => {
    const t = build();
    t.box.carry = { state, apps: ["shop-web", "blog"] };
    await expect(t.svc.runPrepare(ACTOR, ids)).rejects.toMatchObject({ response: { code: "takeover_carry", reason: state, apps: "shop-web, blog" } });
    expect(t.rows.size).toBe(0);
    expect(t.box.events.filter((e) => e.startsWith("coolify-proxy") || e.startsWith("bind:"))).toEqual([]);
  });

  it("an app that lets no visitor in is refused by name before anything is planned, and again before the switch", async () => {
    const t = build();
    t.box.closed = ["shop-web"];
    await expect(t.svc.runPrepare(ACTOR, ids)).rejects.toMatchObject({ response: { code: "takeover_carry", reason: "closed", apps: "shop-web" } });
    expect(t.rows.size).toBe(0);
    t.box.closed = [];
    await t.svc.runPrepare(ACTOR, ids);
    t.box.closed = ["shop-web"];
    await expect(t.svc.runSwap(ACTOR, "run1")).rejects.toMatchObject({ response: { code: "takeover_carry", reason: "closed" } });
    expect(t.box.events.filter((e) => e.startsWith("coolify-proxy"))).toEqual([]);
    t.box.closed = [];
    expect((await t.svc.runSwap(ACTOR, "run1")).status).toBe("SWAPPED");
  });

  it("a swap on apps that were tested before their settings were carried is refused and stops nothing", async () => {
    const t = build();
    await t.svc.runPrepare(ACTOR, ids);
    t.box.carryPendingCount = 2;
    await expect(t.svc.runSwap(ACTOR, "run1")).rejects.toMatchObject({ response: { code: "takeover_carry", reason: "stale" } });
    expect(t.box.events.filter((e) => e.startsWith("coolify-proxy"))).toEqual([]);
    t.box.carryPendingCount = 0;
    expect((await t.svc.runSwap(ACTOR, "run1")).status).toBe("SWAPPED");
  });
});

// ───────────────────────────── apps with no domain (workers) ─────────────────────────────

const worker: BoxApp = { appId: "appwrk", itemRef: "app:s1:wrkuuid", name: "queue-worker", host: "", ctrId: H("e"), ctrName: "wrkuuid-20261125T101010", image: "wrkuuid:eee555" };
const wItem = (v: { items: TakeoverItemView[] }): TakeoverItemView => v.items.find((i) => i.itemRef === worker.itemRef) as TakeoverItemView;

describe("an app with no domain is part of the takeover", () => {
  it("is planned like any other app: not left out, no domain to check, switched at the swap and judged by its container", async () => {
    const t = build({ apps: [web, worker] });
    const v = await plan(t);
    expect(wItem(v)).toMatchObject({ afterSwitch: true, ready: "pending", domains: [] });
    expect(wItem(v).skipped).toBeUndefined();
    expect(wItem(v).issues).toBeUndefined();
    expect(v.items.find((i) => i.itemRef === web.itemRef)?.afterSwitch).toBeUndefined();
  });
  it("is adopted with its image like the others but never started beside Coolify's copy (it would work twice), and it does not block the swap for lack of a probe", async () => {
    const t = build({ apps: [web, worker] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(wItem(v)).toMatchObject({ domains: [] });
    expect([...t.box.tags].some((x) => x.startsWith("tugra_appwrk:"))).toBe(true); // the image was adopted
    expect(t.box.tugraRunning.has("appwrk")).toBe(false);
    expect(t.box.events).not.toContain("tugra-app:start:appwrk");
    expect(t.box.ctrs.get(worker.ctrId)!.running).toBe(true);
    expect(v.items.find((i) => i.itemRef === web.itemRef)?.domains[0].tempCheck).toBe("ok");
    expect(v.status).toBe("TESTING");
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).resolves.toMatchObject({ status: "SWAPPED" });
  });
  it("with nothing else sharing data, the swap stops Coolify's copy first and then starts Tugra's, then judges it by its container", async () => {
    const t = build({ apps: [web, worker] });
    const v = await swapOk(t);
    expect(v.status).toBe("SWAPPED");
    const at = (e: string) => t.box.events.indexOf(e);
    expect(at("coolify-ctr:stop:wrkuuid-20261125T101010")).toBeGreaterThan(-1);
    expect(at("coolify-ctr:stop:wrkuuid-20261125T101010")).toBeLessThan(at("tugra-app:start:appwrk"));
    expect(t.box.ctrs.get(worker.ctrId)!.running).toBe(false);
    expect(t.box.tugraRunning.has("appwrk")).toBe(true);
    expect(wItem(v)).toMatchObject({ ready: "ok" });
    expect(t.box.events.filter((e) => e === "appready").length).toBeGreaterThanOrEqual(2); // stable over two polls
    // the web app that has a domain is stopped on Coolify's side only once Tugra's proxy serves it (nothing runs twice after the switch)
    expect(t.box.events.indexOf("coolify-ctr:stop:webuuid-20261125T101010")).toBeGreaterThan(t.box.events.indexOf("proxy:start:public"));
  });
  it("starts it after the database it talks to, with Coolify's copy quiet before the database is read and stopped", async () => {
    const t = withDb({ apps: [web, worker] });
    t.box.mentions.add("appwrk");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    const at = (e: string) => t.box.events.indexOf(e);
    expect(at("coolify-ctr:stop:wrkuuid-20261125T101010")).toBeLessThan(at("dbfp"));
    expect(at("coolify-ctr:stop:pguuid")).toBeLessThan(at("tugra-db:start:db1"));
    expect(at("tugra-db:start:db1")).toBeLessThan(at("tugra-app:start:appwrk"));
    expect(wItem(v).ready).toBe("ok");
  });
  it("one that does not come up puts the swap back, names the app, and Coolify runs it again with Tugra's copy stopped first", async () => {
    const t = build({ apps: [web, worker] });
    t.box.appExits.add("appwrk");
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("app_not_ready");
    expect(wItem(v)).toMatchObject({ ready: "failed" });
    expect(t.box.ctrs.get(worker.ctrId)!.running).toBe(true);
    expect(t.box.tugraRunning.has("appwrk")).toBe(false);
    expect(t.box.coolifyProxy.running).toBe(true);
    const at = (e: string) => t.box.events.indexOf(e);
    expect(at("tugra-app:stop:appwrk")).toBeLessThan(at("coolify-ctr:start:wrkuuid-20261125T101010")); // never both at once, on the way back either
  });
  it("one that keeps starting (never steady) fails the same way after the polls are used", async () => {
    const t = build({ apps: [web, worker] });
    t.box.booting.set("appwrk", 10_000);
    const v = await swapOk(t);
    expect(v).toMatchObject({ status: "FAILED", failureCode: "app_not_ready" });
  });
  it("a rebuild asked for an app with no domain is declined (it would be built and started beside Coolify's copy), the image is reused", async () => {
    const t = build({ apps: [web, worker] });
    const v = await t.svc.runPrepare(ACTOR, { runId: "run1", serverId: "srv1", opId: "op1", rebuild: [worker.itemRef] });
        const item = (await t.svc.runView(ACTOR, "run1")).items.find((i) => i.itemRef === worker.itemRef)!;
    expect(item).toMatchObject({ buildMode: "reuse-image", rebuildDeclined: true });
    expect(t.box.events).not.toContain("tugra-app:start:appwrk");
  });
  it("a server whose apps have no domain at all (only workers) still switches, has no certificate to carry, and verifies once the workers are up", async () => {
    const t = build({ apps: [worker] });
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    expect(t.box.fallback.size).toBe(0);
    expect(wItem(p).ready).toBe("ok");
    expect((await t.svc.verify(ACTOR, p.id)).status).toBe("VERIFIED");
  });
  it("a worker with a data volume is switched like an app that shares data, and judged by its container too", async () => {
    const t = build({ apps: [web, { ...worker, mounts: [{ type: "volume", source: "wrkuuid-data", dest: "/data", rw: true }], volumes: [{ name: "data", path: "/data" }] }] });
    const p = await plan(t);
    expect(wItem(p)).toMatchObject({ exclusive: true, ready: "pending" });
    await t.svc.test(ACTOR, p.id);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(wItem(v).ready).toBe("ok");
  });
  it("is verified only once its container is up, besides the domains", async () => {
    const t = build({ apps: [web, worker] });
    const p = await swapOk(t);
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("VERIFIED");
    (t.rows.get(p.id)!.items as Array<{ itemRef: string; ready: string }>).find((i) => i.itemRef === worker.itemRef)!.ready = "failed";
    expect((await t.svc.verify(ACTOR, p.id)).status).toBe("SWAPPED");
  });
  it("a give-back stops Tugra's copy before Coolify's starts, and a later test starts over", async () => {
    const t = build({ apps: [web, worker] });
    const p = await swapOk(t);
    t.box.events.length = 0;
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    const at = (e: string) => t.box.events.indexOf(e);
    expect(at("tugra-app:stop:appwrk")).toBeGreaterThan(-1);
    expect(at("tugra-app:stop:appwrk")).toBeLessThan(at("coolify-ctr:start:wrkuuid-20261125T101010"));
    expect(t.box.ctrs.get(worker.ctrId)!.running).toBe(true);
  });
  it("a takeover planned before this left the app out: it is put back and planned again with the app in it, before anything is switched", async () => {
    const t = build({ apps: [web, worker] });
    const ids = { runId: "run1", serverId: "srv1", opId: "op1" };
    await t.svc.runPrepare(ACTOR, ids);
    const first = [...t.rows.values()][0];
    // what such a takeover looks like in the table: the app skipped for no_domain and never prepared
    const items = first.items as Array<Record<string, unknown>>;
    const w = items.find((i) => i.itemRef === worker.itemRef)!;
    Object.assign(w, { state: "skipped", issues: ["no_domain"], afterSwitch: undefined, ready: undefined, container: null });
    const v = await t.svc.runPrepare(ACTOR, ids);
    expect(t.rows.size).toBe(2);
    expect(first.status).toBe("GIVEN_BACK");
    expect(v.status).toBe("TESTING");
    expect(v.items.find((i) => i.itemRef === worker.itemRef)).toMatchObject({ afterSwitch: true });
    expect(v.items.find((i) => i.itemRef === worker.itemRef)?.skipped).toBeUndefined();
    expect(t.box.tugraRunning.has("appwrk")).toBe(false);
  });
  it.each([["container_changed"], ["container_absent"], ["container_restarting"], ["container_paused"], ["db_image_differs"]])("an item an earlier plan left out as %s is read again: the takeover is put back and planned anew", async (issue) => {
    const t = build({ apps: [web, worker] });
    const ids = { runId: "run1", serverId: "srv1", opId: "op1" };
    await t.svc.runPrepare(ACTOR, ids);
    const first = [...t.rows.values()][0];
    const w = (first.items as Array<Record<string, unknown>>).find((i) => i.itemRef === worker.itemRef)!;
    Object.assign(w, { state: "skipped", issues: [issue], afterSwitch: undefined, ready: undefined, container: null });
    const v = await t.svc.runPrepare(ACTOR, ids);
    expect(t.rows.size).toBe(2);
    expect(first.status).toBe("GIVEN_BACK");
    expect(v.items.find((i) => i.itemRef === worker.itemRef)?.skipped).toBeUndefined();
  });
  it("a takeover that is already swapped is never replanned, whatever it says", async () => {
    const t = build({ apps: [web, worker] });
    const ids = { runId: "run1", serverId: "srv1", opId: "op1" };
    await t.svc.runPrepare(ACTOR, ids);
    await t.svc.runSwap(ACTOR, "run1");
    const first = [...t.rows.values()][0];
    (first.items as Array<Record<string, unknown>>).find((i) => i.itemRef === worker.itemRef)!.issues = ["no_domain"];
    (first.items as Array<Record<string, unknown>>).find((i) => i.itemRef === worker.itemRef)!.state = "skipped";
    first.status = "SWAPPED";
    await expect(t.svc.runPrepare(ACTOR, ids)).resolves.toMatchObject({ status: "SWAPPED" });
    expect(t.rows.size).toBe(1);
  });
});

// ───────────────────────────── never two writers ─────────────────────────────

describe("never two writers: Coolify can never start a second copy of a moved resource", () => {
  const api = (t: ReturnType<typeof build>) => {
    const a = new FakeCoolifyApi();
    a.auto.set("webuuid", true).set("dbuuid", true);
    a.tasks.set("dbuuid", [{ uuid: "task1", name: "nightly report", enabled: true }, { uuid: "task2", name: "off already", enabled: false }]);
    t.box.api = a;
    return a;
  };
  it("at the switch, Coolify's auto-deploy and scheduled tasks of every moved app are switched off through its API (recorded), the page says which, and the give-back turns them on again", async () => {
    const t = build();
    const a = api(t);
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    expect(a.calls.sort()).toEqual(["auto:dbuuid:false", "auto:webuuid:false", "task:dbuuid:task1:false"]);
    expect(p.coolifySide).toMatchObject({ api: "done", guard: "on" });
    expect(p.coolifySide?.switchedOff).toEqual(expect.arrayContaining([{ name: "web", what: "auto_deploy" }, { name: "api", what: "auto_deploy" }, { name: "api: nightly report", what: "scheduled_task" }]));
    // a task that was already off is not touched, and nothing names a uuid on the page
    expect(JSON.stringify(p.coolifySide)).not.toMatch(/uuid|task2/);
    const back = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(back.status).toBe("GIVEN_BACK");
    expect(a.calls.filter((c) => c.endsWith(":true")).sort()).toEqual(["auto:dbuuid:true", "auto:webuuid:true", "task:dbuuid:task1:true"]);
    expect(back.coolifySide?.switchedOff).toEqual([]);
  });
  it("a token that may not change settings switches nothing off: the page says so and the guard still keeps Coolify's copies stopped", async () => {
    const t = build();
    api(t).readOnly = true;
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    expect(p.coolifySide).toMatchObject({ api: "refused", guard: "on" });
    expect(p.coolifySide?.notSwitched.length).toBeGreaterThan(0);
  });
  it("with no Coolify API token at all the page says auto-deploy stays on in Coolify, and the guard stands", async () => {
    const t = build();
    const p = await swapOk(t);
    expect(p.coolifySide).toMatchObject({ api: "no_token", guard: "on" });
  });
  it("a git push deploy after the switch (a new Coolify container on the same data) is stopped at once by the guard and raised as an alert by name", async () => {
    const t = build();
    const p = await swapOk(t);
    expect(t.box.guard?.uuids.sort()).toEqual(["dbuuid", "webuuid"]);
    t.box.coolifyRedeploy(data, H("9"));
    expect(t.box.ctrs.get(H("9"))!.running).toBe(false);
    await t.svc.sweepFallbacks();
    expect(t.box.notifications).toEqual([expect.objectContaining({ teamId: "team1", event: "coolify_start_blocked", ctx: expect.objectContaining({ serverName: "edge-box", names: "dbuuid-20261127T101010" }) })]);
    const v = await t.svc.get(ACTOR, p.id);
    expect(v.coolifySide?.blockedStarts).toEqual([{ name: "dbuuid-20261127T101010", at: "2026-11-27T10:10:10Z" }]);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.guard", meta: expect.objectContaining({ stopped: 1 }) }));
    // the same stop is raised once
    await t.svc.sweepFallbacks();
    expect(t.box.notifications).toHaveLength(1);
  });
  it("a Start pressed in Coolify for a moved app is stopped by the guard; the give-back takes the guard away first, so Coolify's own containers do start again", async () => {
    const t = build();
    const p = await swapOk(t);
    t.box.coolifyStarts(H("b"));
    expect(t.box.ctrs.get(H("b"))!.running).toBe(false);
    const back = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(back.status).toBe("GIVEN_BACK");
    expect(t.box.guard).toBeNull();
    expect(t.box.ctrs.get(H("a"))!.running).toBe(true);
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true);
  });
  it("a guard that cannot be put on the box puts the switch back: Coolify serves as before", async () => {
    const t = build();
    t.box.guardFails = true;
    const v = await swapOk(t);
    expect(v).toMatchObject({ status: "FAILED", failureCode: "guard_failed" });
    expect(t.box.coolifyProxy.running).toBe(true);
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true);
    expect(t.box.tugraRunning.has("appdb")).toBe(false);
  });
  it("a guard that stopped running is put back by the timer", async () => {
    const t = build();
    await swapOk(t);
    t.box.guard!.running = false;
    await t.svc.sweepFallbacks();
    expect(t.box.guard?.running).toBe(true);
  });

  it("a recorded Coolify container that is gone or was replaced at the switch is never taken as stopped: nothing is stopped and the test is put back", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.coolifyRedeploy(data, H("9")); // a push deploy between the test and the switch: the recorded id is gone, a new container runs on the data
    const before = t.box.events.length;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v).toMatchObject({ status: "FAILED", failureCode: "exclusive_gone", reversed: true });
    expect(t.box.events.slice(before).some((e) => e.startsWith("coolify-ctr:stop") || e.startsWith("policy:") || e === "coolify-proxy:stop")).toBe(false);
    expect(t.box.ctrs.get(H("9"))!.running).toBe(true);
    expect(t.box.tugraRunning.has("appdb")).toBe(false);
  });
  it("any other container that writes to the data Tugra's copy is about to start on refuses the start by name, and the switch is put back", async () => {
    const t = build();
    t.box.strangers.push({ name: "backup-sidecar", managed: false, mounts: [{ type: "volume", source: "dbuuid-data", rw: true }] });
    const v = await swapOk(t);
    expect(v).toMatchObject({ status: "FAILED", failureCode: "volume_in_use" });
    expect(v.coolifySide?.holder).toBe("backup-sidecar");
    expect(t.box.tugraRunning.has("appdb")).toBe(false);
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true);
  });
  it("a container that only reads the data is not a second writer", async () => {
    const t = build();
    t.box.strangers.push({ name: "reader", managed: false, mounts: [{ type: "volume", source: "dbuuid-data", rw: false }] });
    expect((await swapOk(t)).status).toBe("SWAPPED");
  });

  it("every Coolify volume Tugra runs on is pinned at the test, so neither Coolify's cleanup nor \"Delete volumes\" can remove it, and the pins go on give-back", async () => {
    const t = build();
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect([...t.box.pins]).toEqual(["dbuuid-data"]);
    expect(v.coolifySide?.pinned).toBe(1);
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    // checked again at the switch: a pin that went away is made again before anything stops
    expect(t.box.scripts.some((x) => x.includes("check 'dbuuid-data'"))).toBe(true);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.pins.size).toBe(0);
  });
  it("a volume that cannot be pinned leaves the app out, named, and Tugra never runs on it", async () => {
    const t = build();
    t.box.failPins = true;
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items.find((i) => i.itemRef === data.itemRef)).toMatchObject({ skipped: true, issues: ["volume_pin_failed"] });
  });

  it("a Coolify app that is not part of the move but serves a domain blocks the switch by name, before anything is stopped", async () => {
    const t = build();
    t.box.strangers.push({ name: "otherapp-20261125T101010", routed: true });
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(tested.coolifySide?.blockers).toEqual([{ name: "otherapp-20261125T101010", reason: "not_moved" }]);
    const before = t.box.events.length;
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_box_blocked", container: "otherapp-20261125T101010", reason: "not_moved" } });
    expect(t.box.events.slice(before)).toEqual([]);
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("a preview deployment and a deploy that runs right now block it too; a worker outside the move with no domain does not", async () => {
    const t = build();
    t.box.strangers.push({ name: "webuuid-pr-12", routed: true, preview: true }, { name: "abcd1234", image: "ghcr.io/coollabsio/coolify-helper:1.0.8" }, { name: "lonely-worker-1", routed: false });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers).toEqual([
      { name: "webuuid-pr-12", reason: "preview" },
      { name: "abcd1234", reason: "deploying" },
    ]);
  });
  it("an app left out of the move that uses a database that is switched blocks the switch by its name", async () => {
    const t = withDb({ apps: [web, { ...data, volumes: [] }] }); // the data app is left out: its volume has no counterpart
    t.box.mentions.add("appdb");
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers).toContainEqual({ name: "api", reason: "uses_moved_db" });
  });
  it("a database that Coolify backs up and Tugra does not blocks the switch by name (Coolify cannot back it up after the move); with Tugra's backup on it is fine", async () => {
    const t = withDb();
    const a = new FakeCoolifyApi();
    a.backups.set("pguuid", [{ uuid: "bk1", name: "0 3 * * *", enabled: true }]);
    t.box.api = a;
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers).toContainEqual({ name: "main", reason: "db_backup_missing" });
    t.box.backupOn.add("db1");
    const again = await t.svc.test(ACTOR, p.id);
    expect(again.coolifySide?.blockers).toEqual([]);
    // and at the switch Coolify's backup schedule is switched off (Tugra's runs now), given back on the way back
    const sw = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(sw.status).toBe("SWAPPED");
    expect(a.calls).toContain("backup:pguuid:bk1:false");
  });

  it("a public database: Coolify's port proxy is stopped with the apps before Tugra's database publishes the port, and started again on give-back", async () => {
    const t = withDb({ db: { publicPort: 5433 } });
    const proxy = t.box.proxyIdOf({ ...pg, publicPort: 5433 });
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    expect(t.box.ctrs.get(proxy)!.running).toBe(false);
    expect(t.box.ctrs.get(proxy)!.restart).toBe("no");
    expect(t.box.tugraDbRunning.has("db1")).toBe(true);
    // the guard keeps it stopped too (its name is the database's)
    t.box.coolifyStarts(proxy);
    expect(t.box.ctrs.get(proxy)!.running).toBe(false);
    const back = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(back.status).toBe("GIVEN_BACK");
    expect(t.box.ctrs.get(proxy)!.running).toBe(true);
    expect(t.box.ctrs.get(proxy)!.restart).toBe("unless-stopped");
  });
  it("another container holding the host port a database publishes blocks the switch by name", async () => {
    const t = withDb({ db: { publicPort: 5433 } });
    t.box.strangers.push({ name: "old-pgbouncer", managed: false, ports: [5433] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers).toContainEqual({ name: "old-pgbouncer", reason: "port_held" });
  });
  it("a database whose Coolify container publishes a host port itself that Tugra's copy would not is blocked by name: its clients would lose it", async () => {
    const t = withDb();
    t.box.ctrs.get(pg.ctrId)!.ports = [5432];
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers).toContainEqual({ name: "main (5432)", reason: "port_not_carried" });
  });
  it("an app that reaches the database by the server's public port is never tested alongside (the port is one of the names looked for)", async () => {
    const t = withDb({ db: { publicPort: 5433 } });
    const seen: string[][] = [];
    (t.box as unknown as { appMentions: (id: string, needles: readonly string[]) => Promise<boolean> }).appMentions = async (_id, needles) => {
      seen.push([...needles]);
      return false;
    };
    await plan(t);
    expect(seen[0]).toEqual(expect.arrayContaining(["tugra_db_db1", "pguuid", ":5433"]));
  });

  it("an app whose Coolify container is a live client of a switched database (by address, whatever its environment says) is switched, never run alongside", async () => {
    const t = withDb();
    t.box.dbClients.set(pg.ctrId, [t.box.ipOfCtr(web.ctrId)]);
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items.find((i) => i.itemRef === web.itemRef)).toMatchObject({ afterSwitch: true, switchReason: "db_client" });
    expect(t.box.tugraRunning.has("appweb")).toBe(false);
  });
  it("a container outside the move connected to a switched database blocks the switch by name; a client from outside the server is only said", async () => {
    const t = withDb();
    t.box.strangers.push({ name: "reporting-cron", managed: false });
    t.box.dbClients.set(pg.ctrId, [t.box.ipOfStranger(0), "203.0.113.50"]);
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.blockers).toContainEqual({ name: "reporting-cron", reason: "uses_moved_db" });
    expect(v.coolifySide?.warnings).toContainEqual({ name: "main (203.0.113.50)", reason: "external_client" });
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_box_blocked", container: "reporting-cron", reason: "uses_moved_db" } });
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
  });
  it("a copy the box has no memory for is not started next to Coolify's: it is switched, and checked after the switch", async () => {
    const api: BoxApp = { appId: "appapi", itemRef: "app:s1:apiuuid", name: "api", host: "api2.example.com", ctrId: H("f"), ctrName: "apiuuid-20261125T101010", image: "apiuuid:fff666" };
    const t = build({ apps: [web, api] });
    const GiB = 1024 ** 3;
    // 1 GiB free on a 4 GiB box: web uses 900 MiB now (a second copy would leave under 256 MiB), api 100 MiB
    t.box.memory = { avail: GiB, total: 4 * GiB, use: new Map([[web.ctrId, 900 * 1024 ** 2], [api.ctrId, 100 * 1024 ** 2]]) };
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items.find((i) => i.itemRef === web.itemRef)).toMatchObject({ afterSwitch: true, switchReason: "memory" });
    expect(v.items.find((i) => i.itemRef === api.itemRef)?.switchReason).toBeUndefined();
    expect(t.box.tugraRunning.has("appweb")).toBe(false);
    expect(t.box.tugraRunning.has(api.appId)).toBe(true);
    const s = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(s.status).toBe("SWAPPED");
    expect(t.box.tugraRunning.has("appweb")).toBe(true);
  });

  it("a box whose memory cannot be read starts the copies next to Coolify's as before", async () => {
    const t = build({ apps: [web] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].switchReason).toBeUndefined();
    expect(t.box.tugraRunning.has("appweb")).toBe(true);
  });

  it("an app whose variables say it sends mail or runs jobs is never started next to Coolify's copy: it would do that work twice", async () => {
    const t = build({ apps: [web] });
    t.box.envKeys.set("appweb", ["APP_URL", "MAIL_HOST", "DB_PASSWORD"]);
    const p = await plan(t);
    expect(p.items[0]).toMatchObject({ afterSwitch: true, switchReason: "background" });
    await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraRunning.has("appweb")).toBe(false);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    // switched: Coolify's copy stopped before Tugra's started
    expect(t.box.events.indexOf("coolify-ctr:stop:webuuid-20261125T101010")).toBeLessThan(t.box.events.indexOf("tugra-app:start:appweb"));
  });

  it("the give-back proves Tugra's copy stopped before Coolify's starts on the same data: a stop that hangs leaves Coolify's stopped and names what still runs", async () => {
    const t = build();
    const p = await swapOk(t);
    t.box.stuckTugra.add("appdb");
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v).toMatchObject({ status: "FAILED", failureCode: "give_back_unproven" });
    expect(v.coolifySide?.holder).toBe("tugra_appdb");
    expect(t.box.ctrs.get(H("b"))!.running).toBe(false);
    // once it stops, the give-back goes through
    t.box.stuckTugra.delete("appdb");
    const again = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(again.status).toBe("GIVEN_BACK");
    expect(t.box.ctrs.get(H("b"))!.running).toBe(true);
  });

  it("an app started at the switch that is still coming up is not judged failed: its domain waits (still starting) and the next check judges it", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.booting.set("appdb", 40);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(v.items.find((i) => i.itemRef === data.itemRef)?.domains[0].finalCheck).toBe("pending");
    t.box.booting.delete("appdb");
    const later = await t.svc.verify(ACTOR, p.id);
    expect(later.items.find((i) => i.itemRef === data.itemRef)?.domains[0].finalCheck).toBe("ok");
  });

  it("Test again after a database login failure reads the login again: a fixed cause is picked up", async () => {
    const t = withDb();
    t.box.dbLoginUnreadable.add("db1");
    const p = await plan(t);
    const first = await t.svc.test(ACTOR, p.id);
    expect(dbItem(first)).toMatchObject({ skipped: true, issues: ["db_login_unreadable"] });
    t.box.dbLoginUnreadable.delete("db1"); // the owner fixed it
    const again = await t.svc.test(ACTOR, p.id);
    expect(dbItem(again).skipped).toBeUndefined();
    expect((again.items.find((i) => i.itemRef === pg.itemRef) as { login?: { state: string } }).login).toEqual({ state: "same" });
  });
  it("a structural reason (Coolify does not run it) is never cleared by Test again", async () => {
    const t = build({ apps: [web, { ...web, appId: "appgone", itemRef: "app:s1:gone", ctrId: H("c"), ctrName: "gone-20261125T101010", host: "gone.example.com", image: "gone:1", ctrRunning: false }] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const again = await t.svc.test(ACTOR, p.id);
    expect(again.items.find((i) => i.itemRef === "app:s1:gone")).toMatchObject({ skipped: true, issues: ["container_absent"] });
  });
});

describe("the whole box, read as it really is", () => {
  it("Coolify's public port proxy carries no Coolify label (it is started from a compose file with none): it is still found, stopped before Tugra's database takes the port, and kept stopped by the guard", async () => {
    const t = withDb({ db: { publicPort: 5433 } });
    const proxy = t.box.proxyIdOf({ ...pg, publicPort: 5433 });
    expect(t.box.ctrs.get(proxy)!.managed).toBe(false);
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    expect(t.box.ctrs.get(proxy)!.running).toBe(false);
    expect(t.box.tugraDbRunning.has("db1")).toBe(true);
    const guard = t.box.scripts.find((s) => s.includes("docker run -d --name tugra-coolify-guard"))!;
    const loop = Buffer.from(/TUGRA_GUARD_B64='([A-Za-z0-9+/=]+)'/.exec(guard)![1], "base64").toString("utf8");
    expect(loop).toContain("'pguuid'-proxy) return 0 ;;");
    expect(loop).not.toContain("--filter label=coolify.managed=true");
  });
  it("a box with more containers than one command may return is read page by page, and judged like a small one", async () => {
    const t = build();
    for (let n = 0; n < 400; n++) t.box.strangers.push({ name: `side-car-${n}`, managed: false, mounts: [{ type: "bind", source: `/srv/sidecar/${n}/a-rather-long-folder-name`, rw: true }] });
    const v = await swapOk(t);
    expect(v.status).toBe("SWAPPED");
    expect(t.box.census.pages).toBeGreaterThan(1);
    expect(v.coolifySide?.blockers).toEqual([]);
  });
  it("who is connected to a database that could not be read is said on the page, never taken as nobody", async () => {
    const t = withDb();
    t.box.dbClientsFail.add(pg.ctrId);
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.warnings).toContainEqual({ name: "main", reason: "clients_unread" });
    const ok = withDb();
    const q = await plan(ok);
    expect((await ok.svc.test(ACTOR, q.id)).coolifySide?.warnings.some((w) => w.reason === "clients_unread")).toBe(false);
  });
  it("every app tested next to Coolify's copy is named: work it does on its own that no variable gives away would run twice until the switch", async () => {
    const t = build();
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.coolifySide?.warnings).toContainEqual({ name: "web", reason: "tested_alongside" });
    // the app switched with its data is never run alongside, so it is not named
    expect(v.coolifySide?.warnings.some((w) => w.name === "api" && w.reason === "tested_alongside")).toBe(false);
  });

  const stopHook = (t: ReturnType<typeof build>, act: () => void) => {
    let fired = false;
    t.box.onScript = (s) => {
      if (!fired && s.includes("TUGRA_STOP") && s.includes(`stop_one '${worker.ctrId}'`)) {
        fired = true;
        act();
      }
    };
  };
  it("a Coolify container replaced while the switch stops them (a deploy in the middle) puts the switch back AND starts the others again: no app is left stopped", async () => {
    const t = build({ apps: [web, data, worker] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    stopHook(t, () => t.box.coolifyRedeploy(worker, H("8")));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v).toMatchObject({ status: "FAILED", failureCode: "exclusive_gone", reversed: true });
    // the app that shares data was stopped in the same step: it runs again with its own restart policy
    expect(t.box.ctrs.get(data.ctrId)!.running).toBe(true);
    expect(t.box.ctrs.get(data.ctrId)!.restart).toBe("unless-stopped");
    // the replaced one runs as Coolify's new deploy, and nothing of Tugra's runs beside it
    expect(t.box.ctrs.get(H("8"))!.running).toBe(true);
    expect(t.box.tugraRunning.has("appwrk")).toBe(false);
    expect(t.box.tugraRunning.has("appdb")).toBe(false);
    expect(t.box.coolifyProxy.running).toBe(true);
    expect(v.coolifySide?.gone).toBeUndefined();
  });
  it("a Coolify container removed in the middle of the switch: the others start again, the page names the one that is gone, and the give-back finishes once Coolify runs it again", async () => {
    const t = build({ apps: [web, data, worker] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    stopHook(t, () => t.box.ctrs.delete(worker.ctrId));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v).toMatchObject({ status: "FAILED", failureCode: "give_back_failed" });
    expect(t.box.ctrs.get(data.ctrId)!.running).toBe(true);
    expect(v.coolifySide?.gone).toEqual(["queue-worker"]);
    expect(t.box.tugraRunning.has("appwrk")).toBe(false);
    // the owner starts it in Coolify (a new container): the give-back goes through
    t.box.ctrs.set(H("7"), { name: "wrkuuid-20261128T090000", image: worker.image, running: true, restart: "unless-stopped", mounts: [] });
    const back = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(back.status).toBe("GIVEN_BACK");
    expect(back.coolifySide?.gone).toBeUndefined();
    expect(t.box.ctrs.get(data.ctrId)!.running).toBe(true);
  });
  it("after Tugra took the ports, a Coolify container that is gone leaves everything as it is: Tugra keeps serving and the page names it", async () => {
    const t = build({ apps: [web, data, worker] });
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    t.box.ctrs.delete(worker.ctrId);
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v).toMatchObject({ status: "FAILED", failureCode: "give_back_failed" });
    expect(v.coolifySide?.gone).toEqual(["queue-worker"]);
    expect(t.box.tugraRunning.has("appdb")).toBe(true);
    expect(t.box.tugraRunning.has("appwrk")).toBe(true);
  });
});

describe("an app runs exactly like Coolify's container", () => {
  const tuned: BoxApp = { ...web, run: { env: ["PORT=8080", "HOST=0.0.0.0", `COOLIFY_CONTAINER_NAME=${web.ctrName}`], host: { Ulimits: [{ Name: "nofile", Soft: 262144, Hard: 262144 }], Tmpfs: { "/run/cache": "size=64m" }, MemorySwappiness: 60, CpuShares: 1024 }, aliases: [web.ctrName, "api-internal"] } };

  it("records what Coolify's container runs beyond the record and proves Tugra's running copy is the same", async () => {
    const t = build({ apps: [tuned] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const carry = t.box.appCarry.get("appweb") as { host?: Record<string, unknown>; env?: string[] };
    expect(carry.host).toMatchObject({ ulimits: [{ name: "nofile", soft: 262144, hard: 262144 }], tmpfs: { "/run/cache": "size=64m" }, memorySwappiness: 60, cpuShares: 1024 });
    // Coolify's own container name rides along (the box confirmed it by hash); no other value is in the carry
    expect(carry.env).toEqual([`COOLIFY_CONTAINER_NAME=${web.ctrName}`]);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBeUndefined();
    expect(item.spec).toEqual({ state: "same" });
  });

  it("a git-built app keeps Coolify's commit and its empty runtime variables (a worker with no domain, no branch)", async () => {
    const sha = "3f9c2b1e8d7a6c5b4a3f2e1d0c9b8a7f6e5d4c3b";
    const git: BoxApp = { ...web, image: `webuuid:${sha}`, run: { env: ["PORT=3000", `COOLIFY_CONTAINER_NAME=${web.ctrName}`, `SOURCE_COMMIT=${sha}`, "COOLIFY_URL=", "COOLIFY_FQDN=", "COOLIFY_BRANCH=", "COOLIFY_RESOURCE_UUID=webuuid"] } };
    const t = build({ apps: [git] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBeUndefined();
    expect(item.spec).toEqual({ state: "same" });
    expect((t.box.appCarry.get("appweb") as { env?: string[] }).env).toEqual(expect.arrayContaining([`SOURCE_COMMIT=${sha}`, "COOLIFY_URL=", "COOLIFY_FQDN=", "COOLIFY_BRANCH=", "COOLIFY_RESOURCE_UUID=webuuid"]));
    expect(t.box.adoptCommits).toContain(sha);
  });

  it("a running copy that differs is stopped and left out by name, never with a value", async () => {
    const t = build({ apps: [tuned] });
    // a daemon that started it with another port and without the extra name
    t.box.tugraAppDrift.set("appweb", { env: ["PORT=3000", "HOST=0.0.0.0", `COOLIFY_CONTAINER_NAME=${web.ctrName}`], aliases: [] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBe(true);
    expect(item.issues).toContain("app_runtime_differs");
    expect(item.spec).toEqual({ state: "differs", flags: ["alias:api-internal", "env:PORT"] });
    expect(JSON.stringify(item)).not.toContain("8080");
    expect(t.box.tugraRunning.has("appweb")).toBe(false);
  });

  it("a container with a setting docker run cannot reproduce here (a fixed IP) is left out before anything starts", async () => {
    const t = build({ apps: [{ ...web, run: { host: { NetworkMode: "coolify" } } }] });
    const box = t.box;
    const orig = box.exec.bind(box);
    box.exec = async (sid, script, ms, opts) => {
      const r = await orig(sid, script, ms, opts);
      if (!script.includes("TUGRA_IP_APPRUN")) return r;
      // the Coolify container sits on its network at a fixed address
      return { ...r, output: r.output.replace(/\|host\|([A-Za-z0-9+/=]+)/, (_m, b) => { const o = JSON.parse(Buffer.from(b, "base64").toString()); o.Networks = { coolify: { IPAMConfig: { IPv4Address: "10.0.1.5" } } }; return `|host|${Buffer.from(JSON.stringify(o)).toString("base64")}`; }) };
    };
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items[0];
    expect(item.skipped).toBe(true);
    expect(item.spec).toEqual({ state: "differs", flags: ["ip"] });
    expect(t.box.events.filter((e) => e.startsWith("tugra-app:start"))).toEqual([]);
  });

  it("an app switched at the swap whose copy runs differently puts everything back, named", async () => {
    const t = build({ apps: [{ ...data, run: { host: { Init: true } } }] });
    t.box.tugraAppDrift.set("appdb", { host: {} });
    const v = await swapOk(t);
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("app_runtime_differs");
    expect(v.items[0].spec).toEqual({ state: "differs", flags: ["init"] });
    // Coolify's container runs again, Tugra's is stopped
    expect(t.box.ctrs.get(data.ctrId)?.running).toBe(true);
    expect(t.box.tugraRunning.has("appdb")).toBe(false);
  });
});

describe("an app carries the variables Coolify's deploy put into its container", () => {
  const coolifyEnv = ["PORT=8080", "HOST=0.0.0.0", `COOLIFY_CONTAINER_NAME=${web.ctrName}`, "COOLIFY_FQDN=web.example.com,legacy.example.org", "COOLIFY_URL=https://web.example.com,https://legacy.example.org"];
  const injected: BoxApp = { ...web, run: { env: coolifyEnv } };

  it("adds the keys Tugra's env lacks with Coolify's exact value, names only on the record, the audit and the page; the running copy then matches and the app is not skipped", async () => {
    const t = build({ apps: [injected] });
    // what the import carried: the app's own rows and PORT, none of the variables the deploy added
    t.box.appEnv.set("appweb", { PORT: "8080" });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBeUndefined();
    expect(item.spec).toEqual({ state: "same" });
    expect(item.envCarried).toEqual(["COOLIFY_FQDN", "COOLIFY_URL", "HOST"]);
    expect(t.box.appEnv.get("appweb")).toEqual({ PORT: "8080", HOST: "0.0.0.0", COOLIFY_FQDN: "web.example.com,legacy.example.org", COOLIFY_URL: "https://web.example.com,https://legacy.example.org" });
    // only the three missing names were read
    expect(t.box.envValueReads.map((r) => [...r].sort())).toEqual([["COOLIFY_FQDN", "COOLIFY_URL", "HOST"]]);
    const audit = t.audit.log.mock.calls.map((c) => c[0] as { action: string; meta?: Record<string, unknown> }).find((c) => c.action === "coolify.takeover.env_carried")!;
    expect(audit.meta).toEqual({ app: "web", keys: ["COOLIFY_FQDN", "COOLIFY_URL", "HOST"] });
    // no value anywhere a person or a log can see
    for (const text of [JSON.stringify(v), JSON.stringify(t.audit.log.mock.calls), JSON.stringify(t.prisma.coolifyTakeover.update.mock.calls)]) {
      expect(text).not.toContain("legacy.example.org");
      expect(text).not.toContain("0.0.0.0");
    }
  });

  it("is idempotent: a second test reads and changes nothing, and the app stays in", async () => {
    const t = build({ apps: [injected] });
    t.box.appEnv.set("appweb", { PORT: "8080" });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const reads = t.box.envValueReads.length;
    const writes = t.box.events.filter((e) => e.startsWith("app-env:")).length;
    const again = await t.svc.test(ACTOR, p.id);
    expect(t.box.envValueReads.length).toBe(reads);
    expect(t.box.events.filter((e) => e.startsWith("app-env:")).length).toBe(writes);
    const item = again.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBeUndefined();
    expect(item.spec).toEqual({ state: "same" });
    expect(t.audit.log.mock.calls.filter((c) => (c[0] as { action: string }).action === "coolify.takeover.env_carried")).toHaveLength(1);
  });

  it("sets a key Tugra has with another value to Coolify's value", async () => {
    const t = build({ apps: [injected] });
    t.box.appEnv.set("appweb", { PORT: "3000", HOST: "127.0.0.1", COOLIFY_FQDN: "web.example.com,legacy.example.org", COOLIFY_URL: "https://web.example.com,https://legacy.example.org" });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBeUndefined();
    expect(item.envCarried).toEqual(["HOST", "PORT"]);
    expect(t.box.appEnv.get("appweb")).toMatchObject({ PORT: "8080", HOST: "0.0.0.0" });
  });

  it("keeps a database URL the env remap rewrote to Tugra's database, and the comparison lets it pass (the one allowed change)", async () => {
    const remapped: BoxApp = { ...web, run: { env: [...coolifyEnv, "DATABASE_URL=postgres://app:s3cret@pguuid:5432/main"] } };
    const t = withDb({ apps: [remapped] });
    t.box.appEnv.set("appweb", { PORT: "8080", DATABASE_URL: "postgres://app:s3cret@tugra_db_db1:5432/main" });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBeUndefined();
    expect(item.spec).toEqual({ state: "same" });
    expect(t.box.appEnv.get("appweb")!.DATABASE_URL).toBe("postgres://app:s3cret@tugra_db_db1:5432/main");
    expect(item.envCarried).toEqual(["COOLIFY_FQDN", "COOLIFY_URL", "HOST"]);
    // the remapped key is read (Coolify's own value must name the same database) and never written
    expect(t.box.events.filter((e) => e.startsWith("app-env:")).join("|")).not.toContain("DATABASE_URL");
    expect(JSON.stringify(v)).not.toContain("s3cret");
  });

  it("an app whose environment cannot be written is left out by the names it needed, never a value", async () => {
    const t = build({ apps: [injected] });
    t.box.appEnv.set("appweb", { PORT: "8080" });
    t.box.failAppEnv.add("appweb");
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBe(true);
    expect(item.issues).toContain("app_runtime_differs");
    expect(item.spec).toEqual({ state: "differs", flags: ["env:COOLIFY_FQDN", "env:COOLIFY_URL", "env:HOST"] });
    expect(JSON.stringify(v)).not.toContain("legacy.example.org");
    expect(t.box.events.filter((e) => e.startsWith("tugra-app:start"))).toEqual([]);
  });

  it("without the carry the same app is the case that was skipped: the three names differ", async () => {
    const t = build({ apps: [injected] });
    t.box.appEnv.set("appweb", { PORT: "8080" });
    // a world that cannot write variables keeps the old behaviour: the running copy is compared and named
    (t.box as { carryAppEnv?: unknown }).carryAppEnv = undefined;
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = v.items.find((i) => i.itemRef === web.itemRef)!;
    expect(item.skipped).toBe(true);
    expect(item.spec).toEqual({ state: "differs", flags: ["env:COOLIFY_FQDN", "env:COOLIFY_URL", "env:HOST"] });
  });
});

describe("the page says which sub-step the hub is on", () => {
  it("a test records each item it starts, then the sites it tests, and clears the line when it is done; the switch says so too", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const phases = t.prisma.coolifyTakeover.update.mock.calls.map((c) => (c[0] as { data: { phase?: unknown } }).data).filter((d) => "phase" in d).map((d) => d.phase);
    expect(phases).toEqual(["starting|n=web", "starting|n=api", "testing|c=2", null]);
    expect(phases.at(-1)).toBeNull();
    expect((await t.svc.get(ACTOR, p.id)).phase).toBeNull();
    t.prisma.coolifyTakeover.update.mockClear();
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    const swapPhases = t.prisma.coolifyTakeover.update.mock.calls.map((c) => (c[0] as { data: { phase?: unknown } }).data).filter((d) => "phase" in d).map((d) => d.phase);
    expect(swapPhases[0]).toBe("switching");
    expect(swapPhases.at(-1)).toBeNull();
  });

  it("reads a stored line back as code, name or count, and ignores one it does not know", () => {
    expect(phaseOf("aligning|n=orders-db")).toEqual({ code: "aligning", name: "orders-db" });
    expect(phaseOf("testing|c=4")).toEqual({ code: "testing", count: 4 });
    expect(phaseOf("rm -rf")).toBeNull();
    expect(phaseOf(null)).toBeNull();
  });
});

describe("the switch rests on what Coolify runs now, not on what the test saw", () => {
  it("an app Coolify redeployed since the test (its recorded container is gone) stops the switch before anything is touched and the test is put back", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    // Coolify's auto-deploy replaced the app that shares data with it: the recorded container no longer exists
    t.box.ctrs.delete(data.ctrId);
    // the identity check of every recorded container (never two writers) catches it first and puts the test back to be planned again
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v).toMatchObject({ status: "FAILED", failureCode: "exclusive_gone", reversed: true });
    expect(t.box.events.filter((e) => e.startsWith("coolify-ctr:stop"))).toEqual([]);
  });
});

describe("Coolify redeployed an app between the plan and a test", () => {
  const ids = { runId: "run1", serverId: "srv1", opId: "op1" };
  /** What a push deploy does on the box: a new container, the old one removed; the app's record on the box follows. */
  const redeploy = (t: ReturnType<typeof build>, a: BoxApp, newId: string) => {
    t.box.coolifyRedeploy(a, newId);
    a.ctrId = newId;
    a.ctrName = "webuuid-20261127T101010";
  };

  it("a guided run puts the takeover back and plans it again on the container Coolify runs now", async () => {
    const app: BoxApp = { ...web };
    const t = build({ apps: [app] });
    await t.svc.runPrepare(ACTOR, ids);
    const first = [...t.rows.values()][0];
    expect(first.status).toBe("TESTING");
    redeploy(t, app, H("c"));
    const v = await t.svc.runPrepare(ACTOR, ids);
    expect(t.rows.size).toBe(2);
    expect(first.status).toBe("GIVEN_BACK");
    expect(v.status).toBe("TESTING");
    expect(v.items[0].skipped).toBeUndefined();
    expect(v.items[0].issues ?? []).toEqual([]);
    expect([...t.rows.values()][1].items).toEqual([expect.objectContaining({ container: expect.objectContaining({ id: H("c") }) })]);
  });
  it("containers that are still the ones Coolify runs: no give-back, the same takeover is tested again", async () => {
    const t = build({ apps: [web] });
    await t.svc.runPrepare(ACTOR, ids);
    const first = [...t.rows.values()][0];
    t.box.events.length = 0;
    const v = await t.svc.runPrepare(ACTOR, ids);
    expect(t.rows.size).toBe(1);
    expect(first.status).toBe("TESTING");
    expect(v.status).toBe("TESTING");
    expect([...t.rows.values()][0].items).toEqual([expect.objectContaining({ container: expect.objectContaining({ id: web.ctrId }) })]);
  });
  it("an app left out for an unreadable container is planned again after a redeploy, with the new container", async () => {
    const app: BoxApp = { ...web };
    const t = build({ apps: [app] });
    t.box.appRunUnreadable.add("appweb");
    const v1 = await t.svc.runPrepare(ACTOR, ids);
    expect(v1.items[0]).toMatchObject({ skipped: true, issues: ["app_runtime_unreadable"] });
    redeploy(t, app, H("c"));
    t.box.appRunUnreadable.delete("appweb");
    const v2 = await t.svc.runPrepare(ACTOR, ids);
    expect(t.rows.size).toBe(2);
    expect(v2.items[0].skipped).toBeUndefined();
    expect(v2.items[0].spec).toEqual({ state: "same" });
  });
  it("the standalone test refuses with a clear 409 and changes nothing", async () => {
    const app: BoxApp = { ...web };
    const t = build({ apps: [app] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    redeploy(t, app, H("c"));
    t.box.events.length = 0;
    await expect(t.svc.test(ACTOR, p.id)).rejects.toMatchObject({ status: 409, response: { code: "takeover_source_redeployed" } });
    expect(t.box.events).toEqual([]);
    expect(t.rows.get(p.id)!.status).toBe("TESTING");
  });
  it("a host that cannot be read is not a redeploy: the standalone test keeps saying the host is unreadable", async () => {
    const t = build({ apps: [web] });
    const p = await plan(t);
    t.box.exec = (async () => {
      throw new Error("ssh down");
    }) as never;
    await expect(t.svc.test(ACTOR, p.id)).rejects.toMatchObject({ response: expect.objectContaining({ message: "takeover_host_unreadable" }) });
  });
});

// ───────────────────────────── a test again starts from the facts again ─────────────────────────────

describe("a test again looks at the box again", () => {
  // the host list Coolify gives is not the one the app's record has, so the three names are learned from the container, not guessed
  const coolifyEnv = (name: string) => ["PORT=8080", "HOST=0.0.0.0", `COOLIFY_CONTAINER_NAME=${name}`, "COOLIFY_FQDN=web.example.com,legacy.example.org", "COOLIFY_URL=https://web.example.com,https://legacy.example.org"];
  const injected: BoxApp = { ...web, run: { env: coolifyEnv(web.ctrName) } };
  const caddyfile = ["TUGRA_IP_PXCFG|file|Caddyfile|other", "TUGRA_IP_PXCFG_END"].join("\n");
  const swapRefusal = (t: ReturnType<typeof build>, id: string) => t.svc.swap(ACTOR, id, { confirm: "edge-box" });
  const stops = (t: ReturnType<typeof build>) => t.box.events.filter((e) => e.startsWith("coolify-ctr:stop") || e === "coolify-proxy:stop");

  it("an app left out because it ran differently is planned again by the next test and carries Coolify's variables; a third test changes nothing", async () => {
    const t = build({ apps: [injected] });
    t.box.appEnv.set("appweb", { PORT: "8080" });
    t.box.failAppEnv.add("appweb");
    const p = await plan(t);
    const v1 = await t.svc.test(ACTOR, p.id);
    expect(v1.items[0]).toMatchObject({ skipped: true, issues: ["app_runtime_differs"] });
    t.box.failAppEnv.delete("appweb");
    const v2 = await t.svc.test(ACTOR, p.id);
    const item = v2.items[0];
    expect(item.skipped).toBeUndefined();
    expect(item.spec).toEqual({ state: "same" });
    expect(item.envCarried).toEqual(["COOLIFY_FQDN", "COOLIFY_URL", "HOST"]);
    expect(t.box.appEnv.get("appweb")).toMatchObject({ HOST: "0.0.0.0", COOLIFY_FQDN: "web.example.com,legacy.example.org" });
    expect(item.domains[0].tempCheck).toBe("ok");
    const writes = t.box.events.filter((e) => e.startsWith("app-env:")).length;
    const starts = t.box.events.filter((e) => e === "tugra-app:start:appweb").length;
    await t.svc.test(ACTOR, p.id);
    expect(t.box.events.filter((e) => e.startsWith("app-env:")).length).toBe(writes);
    expect(t.box.events.filter((e) => e === "tugra-app:start:appweb").length).toBe(starts);
  });
  it("an app left out because Coolify's container could not be read is planned again too, with nothing of the old attempt kept", async () => {
    const t = build({ apps: [injected] });
    t.box.appRunUnreadable.add("appweb");
    const p = await plan(t);
    const v1 = await t.svc.test(ACTOR, p.id);
    expect(v1.items[0]).toMatchObject({ skipped: true, issues: ["app_runtime_unreadable"] });
    t.box.appRunUnreadable.delete("appweb");
    const v2 = await t.svc.test(ACTOR, p.id);
    expect(v2.items[0].skipped).toBeUndefined();
    expect(v2.items[0].spec).toEqual({ state: "same" });
  });
  it("a failed build is not reused: the next test starts a new one", async () => {
    const t = build({ apps: [web] });
    const p = await plan(t, ["app:s1:webuuid"]);
    await t.svc.test(ACTOR, p.id);
    t.box.deployStates.set("build1", "FAILED");
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["rebuild_failed"] });
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].skipped).toBeUndefined();
    expect(t.box.deployStates.get("build2")).toBe("RUNNING");
  });
  it("what Coolify's proxy serves from its files is read again at every test and kept on the takeover", async () => {
    const t = build({ apps: [web] });
    t.box.proxyCfg = caddyfile;
    const p = await plan(t);
    expect(p.proxyConfig?.files).toEqual([expect.objectContaining({ file: "Caddyfile", state: "unreadable" })]);
    // the file is gone (or no longer counted): the next test sees it
    t.box.proxyCfg = "TUGRA_IP_PXCFG_END";
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.proxyConfig?.files).toEqual([]);
    expect((t.rows.get(p.id)!.plan as { proxyConfig: { files: unknown[] } }).proxyConfig.files).toEqual([]);
    // a read that failed at the plan is not carried either
    const u = build({ apps: [web] });
    u.box.proxyCfg = "";
    const q = await plan(u);
    expect(q.proxyConfig).toMatchObject({ unread: true });
    u.box.proxyCfg = "TUGRA_IP_PXCFG_END";
    expect((await u.svc.test(ACTOR, q.id)).proxyConfig?.unread).toBeUndefined();
  });

  describe("an app that starts at the switch", () => {
    // talks to the database, so it is not started beside Coolify's copy: its first comparison would be at the switch
    const afterSwitchApp = () => {
      const t = withDb({ apps: [injected] });
      t.box.mentions.add("appweb");
      t.box.appEnv.set("appweb", { PORT: "8080" });
      return t;
    };
    /** a prepared record the way an earlier hub left it: no variables of Coolify's deploy on it */
    const prepareOld = async (t: ReturnType<typeof build>) => {
      const world = t.box as unknown as { carryAppEnv?: unknown };
      const own = world.carryAppEnv;
      world.carryAppEnv = undefined;
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      world.carryAppEnv = own; // the instance never had its own property: put the prototype's back
      delete world.carryAppEnv;
      expect(t.box.appEnv.get("appweb")).toEqual({ PORT: "8080" });
      return p;
    };

    it("is compared with Coolify's container at the next test, not first at the switch: it carries the variables then", async () => {
      const t = afterSwitchApp();
      const p = await prepareOld(t);
      const v = await t.svc.test(ACTOR, p.id);
      const item = v.items.find((i) => i.itemRef === web.itemRef)!;
      expect(item).toMatchObject({ afterSwitch: true, envCarried: ["COOLIFY_FQDN", "COOLIFY_URL", "HOST"] });
      expect(item.skipped).toBeUndefined();
      expect(t.box.appEnv.get("appweb")).toMatchObject({ HOST: "0.0.0.0", COOLIFY_FQDN: "web.example.com,legacy.example.org" });
      expect(t.box.tugraRunning.has("appweb")).toBe(false); // nothing started beside Coolify
      // idempotent: the next test writes nothing
      const writes = t.box.events.filter((e) => e.startsWith("app-env:")).length;
      await t.svc.test(ACTOR, p.id);
      expect(t.box.events.filter((e) => e.startsWith("app-env:")).length).toBe(writes);
      // and the switch then starts it without a difference
      const s = await swapRefusal(t, p.id);
      expect(s.status).toBe("SWAPPED");
    });
    it("one that cannot be carried is left out at the test, by name", async () => {
      const t = afterSwitchApp();
      const p = await prepareOld(t);
      t.box.failAppEnv.add("appweb");
      const v = await t.svc.test(ACTOR, p.id);
      expect(v.items.find((i) => i.itemRef === web.itemRef)).toMatchObject({ skipped: true, issues: ["app_runtime_differs"], spec: { state: "differs", flags: ["env:COOLIFY_FQDN", "env:COOLIFY_URL", "env:HOST"] } });
    });
    it("the switch compares it again before anything is stopped, and refuses by name when it still differs", async () => {
      const t = afterSwitchApp();
      const p = await prepareOld(t);
      // the hub was upgraded without a new test, and the variables cannot be written
      t.box.failAppEnv.add("appweb");
      await expect(swapRefusal(t, p.id)).rejects.toMatchObject({ response: { code: "takeover_app_runtime", app: "web", flags: "env:COOLIFY_FQDN, env:COOLIFY_URL, env:HOST" } });
      expect(stops(t)).toEqual([]);
      expect(t.box.events.some((e) => e.startsWith("tugra-db:start"))).toBe(false);
      expect(t.box.ctrs.get(web.ctrId)!.running).toBe(true);
      // fixed: the same press goes through, and the carry happened before the first stop
      t.box.failAppEnv.delete("appweb");
      const v = await swapRefusal(t, p.id);
      expect(v.status).toBe("SWAPPED");
      expect(t.box.events.findIndex((e) => e.startsWith("app-env:appweb"))).toBeLessThan(t.box.events.findIndex((e) => e.startsWith("coolify-ctr:stop")));
    });
    it("an exclusive app that shares data is held to the same rule", async () => {
      const t = build({ apps: [{ ...data, run: { env: coolifyEnv(data.ctrName) } }] });
      t.box.appEnv.set("appdb", { PORT: "8080" });
      const world = t.box as unknown as { carryAppEnv?: unknown };
      world.carryAppEnv = undefined;
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      delete world.carryAppEnv;
      t.box.failAppEnv.add("appdb");
      await expect(swapRefusal(t, p.id)).rejects.toMatchObject({ response: { code: "takeover_app_runtime", app: "api" } });
      expect(stops(t)).toEqual([]);
    });
  });
  it("an app that cannot be carried is named by 'carry' when the refusal has no setting to name, never by an empty list", async () => {
    const t = build({ apps: [web] });
    t.box.failAppCarry.add("appweb");
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0]).toMatchObject({ skipped: true, spec: { state: "differs", flags: ["carry"] } });
  });
  it("a copy that runs beside Coolify and whose record changed is stopped and made again with the new record", async () => {
    const live: BoxApp = { ...web, run: { env: coolifyEnv(web.ctrName) } };
    const t = build({ apps: [live] });
    t.box.appEnv.set("appweb", { PORT: "8080", HOST: "0.0.0.0", COOLIFY_FQDN: "web.example.com,legacy.example.org", COOLIFY_URL: "https://web.example.com,https://legacy.example.org" });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraRunning.has("appweb")).toBe(true);
    // Coolify's container has a variable more (a redeploy), and the record gets it at the next test
    live.run!.env!.push("COOLIFY_BRANCH=main");
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].skipped).toBeUndefined();
    expect(v.items[0].spec).toEqual({ state: "same" });
    expect(t.box.appEnv.get("appweb")).toMatchObject({ COOLIFY_BRANCH: "main" });
    expect(t.box.events.filter((e) => e === "tugra-app:stop:appweb")).toHaveLength(1);
    expect(t.box.events.filter((e) => e === "tugra-app:start:appweb")).toHaveLength(2);
    expect(t.box.tugraRunning.has("appweb")).toBe(true);
    expect(v.items[0].domains[0].tempCheck).toBe("ok");
  });

  it("the switch looks at Coolify's proxy again: one that was recreated since the test stops it before anything is touched", async () => {
    const t = build({ apps: [web, data] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const before = t.box.events.length;
    t.box.proxyId = H("9");
    await expect(swapRefusal(t, p.id)).rejects.toMatchObject({ response: { code: "takeover_proxy_changed" } });
    expect(t.box.events.slice(before)).toEqual([]);
    // and a proxy that cannot be read is no better
    t.box.proxyId = PROXY_ID;
    t.box.controlPlane = "ghcr.io/coollabsio/coolify:4.7.8";
    await expect(swapRefusal(t, p.id)).rejects.toMatchObject({ response: { code: "takeover_proxy_changed" } });
    expect(t.box.events.slice(before)).toEqual([]);
  });
  it("a proxy recreated since the plan is taken over by the next test, so 'test again' really clears the refusal", async () => {
    const t = build({ apps: [web, data] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.proxyId = H("9");
    await expect(swapRefusal(t, p.id)).rejects.toMatchObject({ response: { code: "takeover_proxy_changed" } });
    await t.svc.test(ACTOR, p.id);
    expect((t.rows.get(p.id)!.plan as { proxy: { containerId: string } }).proxy.containerId).toBe(H("9"));
    expect((await swapRefusal(t, p.id)).status).toBe("SWAPPED");
  });
  it("a give-back finds Coolify's proxy by name when the recorded one is gone and runs again", async () => {
    const t = build({ apps: [web] });
    const p = await swapOk(t);
    expect(p.status).toBe("SWAPPED");
    // Coolify (or the owner) made the proxy again while Tugra served: another id, and it runs once Tugra lets go of the ports
    t.box.proxyId = H("9");
    t.box.coolifyProxy.running = true;
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    // one that does not run is still a failed put-back
    const u = build({ apps: [web] });
    const q = await swapOk(u);
    u.box.proxyId = H("9");
    u.box.coolifyProxy.running = false;
    expect((await u.svc.giveBack(ACTOR, q.id, { confirm: "edge-box" })).status).toBe("FAILED");
  });

  it("the stop of Coolify's containers is given the time the containers need: 120 s each, one after another", async () => {
    const t = build({ apps: [web, data, worker] });
    const seen: Array<{ n: number; ms: number }> = [];
    const orig = t.box.exec.bind(t.box);
    t.box.exec = async (sid, script, ms, opts) => {
      if (script.includes("stop_one()")) seen.push({ n: [...script.matchAll(/^stop_one '/gm)].length, ms: ms ?? 0 });
      return orig(sid, script, ms, opts);
    };
    await swapOk(t);
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) expect(s.ms).toBe(30_000 + 130_000 * s.n);
    expect(seen.reduce((a, s) => a + s.n, 0)).toBeGreaterThanOrEqual(2);
  });

  it("a left-out app whose environment cannot be read counts as using a moved database, and the names looked for are the same as everywhere else", async () => {
    const left: BoxApp = { ...data, appId: "appleft", itemRef: "app:s1:leftuuid", name: "left", host: "left.example.com", ctrId: H("d"), ctrName: "leftuuid-20261125T101010", image: "leftuuid:ccc", volumes: [] };
    const t = withDb({ db: { publicPort: 5433 }, apps: [web, left] });
    t.box.mentionsUnreadable.add("appleft");
    const asked: string[][] = [];
    const orig = t.box.appMentions.bind(t.box);
    (t.box as unknown as { appMentions: (id: string, needles: readonly string[]) => Promise<boolean | null> }).appMentions = async (id, needles) => {
      if (id === "appleft") asked.push([...needles]);
      return orig(id);
    };
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items.find((i) => i.itemRef === left.itemRef)?.skipped).toBe(true);
    expect(v.coolifySide?.blockers).toContainEqual({ name: "left", reason: "uses_moved_db" });
    expect(asked.length).toBeGreaterThan(0);
    for (const needles of asked) expect(needles).toEqual(expect.arrayContaining(["tugra_db_db1", "pguuid", ":5433"]));
  });
});

describe("the images of a takeover are pinned like its volumes", () => {
  /** The image id the box reports for every app and database container. */
  const IMG = `sha256:${"e".repeat(64)}`;

  it("the exact image of every item is pinned at the test (before any alias or start), so no cleanup can delete it; the view counts them", async () => {
    const t = withDb();
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect([...t.box.imagePins]).toEqual([IMG]); // the apps and the database run the same image id on this box: one pin
    expect(v.coolifySide?.imagesPinned).toBe(1);
    expect(t.box.hostEvents).toContain(`imagepin:${IMG}`);
    // the pin script itself is the one that never pulls and never starts
    const script = t.box.scripts.find((s) => s.includes("TUGRA_IP_IPIN") && s.includes("docker create"))!;
    expect(script).toContain("--pull never");
    expect(script).not.toMatch(/docker\s+(start|run|pull)\b/);
    // before the first alias / start of Tugra's copy
    const firstWork = t.box.events.findIndex((e) => e.startsWith("alias:") || e.startsWith("tugra-app:start") || e.startsWith("tugra-db:start"));
    expect(firstWork).toBeGreaterThanOrEqual(0);
  });

  it("is checked again at the switch, kept while Tugra runs the items, and removed on give-back exactly like the volume pins", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const swapped = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(swapped.status).toBe("SWAPPED");
    expect(t.box.scripts.some((x) => /^check 'sha256:e{64}'/m.test(x))).toBe(true);
    expect(t.box.imagePins.has(IMG)).toBe(true); // kept after the switch
    expect(t.box.hostEvents.some((e) => e.startsWith("imageunpin:"))).toBe(false);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.imagePins.size).toBe(0);
    expect(t.box.pins.size).toBe(0);
  });

  it("a pin that went away before the switch is made again, and the switch goes on", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.imagePins.clear();
    expect((await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).status).toBe("SWAPPED");
    expect(t.box.imagePins.has(IMG)).toBe(true);
  });

  it("a pin that cannot be made again refuses the switch with 409, naming the app and its image, and nothing of Coolify's is stopped", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.imagePins.clear();
    t.box.failImagePins = true;
    t.box.events.length = 0;
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({
      response: { statusCode: 409, code: "takeover_image_pin", app: expect.any(String), image: expect.stringMatching(/:/) },
    });
    expect(t.box.events.filter((e) => e.includes(":stop"))).toEqual([]);
  });

  it("an image that cannot be pinned leaves the app out, named, and Tugra never runs on an image nothing protects", async () => {
    const t = build();
    t.box.failImagePins = true;
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    for (const i of v.items) expect(i).toMatchObject({ skipped: true, issues: ["image_pin_failed"] });
    expect(t.box.events.some((e) => e.startsWith("tugra-app:start"))).toBe(false);
  });

  it("an image the box no longer has cannot be kept: the item is left out, never taken over on a guess", async () => {
    const t = build();
    t.box.absentImageIds.add(IMG);
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    for (const i of v.items) expect(i).toMatchObject({ skipped: true, issues: ["image_pin_failed"] });
  });

  it("a takeover recorded before image pins existed (no imagePins in its side record) still gives back", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    const row = t.rows.get(p.id)!;
    delete (row.coolifySide as Record<string, unknown>).imagePins;
    await expect(t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" })).resolves.toMatchObject({ status: "GIVEN_BACK" });
  });
});

describe("the exact image id of Coolify's container is kept under a Tugra-owned local tag when no registry ref names it", () => {
  const D1 = `sha256:${"1".repeat(64)}`;
  const OLD = `sha256:${"5".repeat(64)}`;
  const NEW = `sha256:${"6".repeat(64)}`;
  const search: BoxApp = { ...web, image: "getmeili/meilisearch:latest", imageId: OLD, version: "v1.35.0", repoDigests: [] };
  const localRef = `localhost/tugra-exact/app-appweb:${"5".repeat(12)}`;
  const moved = () => {
    const t = build({ apps: [search] });
    t.box.imageIds.set("getmeili/meilisearch:latest", NEW); // the tag now names a newer image on the box
    return t;
  };

  it("a moved tag: the id of the container's image gets a tag of its own, the record is rewritten to it, the id is pinned, and the item says so with the version label", async () => {
    const t = moved();
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].skipped).toBeUndefined();
    expect([...t.box.localTags]).toEqual([[localRef, OLD]]);
    expect(t.box.exactPins).toEqual([{ kind: "app", id: "appweb", image: "getmeili/meilisearch:latest", version: "v1.35.0", local: localRef }]);
    expect(v.items[0].exactImage).toEqual({ via: "local", version: "v1.35.0" });
    expect(t.box.imagePins.has(OLD)).toBe(true);
    // the tag is made before the record is written and before anything starts
    const ev = t.box.hostEvents.concat(t.box.events);
    expect(ev).toContain(`ltag:${localRef}`);
    expect(t.box.events.indexOf("exact:app:appweb")).toBeLessThan(t.box.events.findIndex((e) => e.startsWith("tugra-app:start")));
  });

  it("the adopted image Tugra's copy runs is the container's image taken BY ID, never by its tag's text (a moved tag would name the newer image)", async () => {
    const t = moved();
    await t.svc.test(ACTOR, (await plan(t)).id);
    expect(t.box.adoptSources).toEqual([OLD]);
  });

  it("a tag that cannot be made for one member leaves no stray tag unrecorded: the ones made before the failure go on give-back", async () => {
    const t = moved();
    t.box.failLocalTags.add(localRef);
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.rows.get(p.id)!.coolifySide).toMatchObject({ localTags: [{ id: OLD, tag: localRef }] });
  });

  it("a digest-pinnable image whose tag still resolves to the container's image keeps the registry pin: no local tag", async () => {
    const t = build({ apps: [{ ...search, repoDigests: [`getmeili/meilisearch@${D1}`] }] });
    t.box.imageIds.set("getmeili/meilisearch:latest", OLD);
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(t.box.localTags.size).toBe(0);
    expect(t.box.exactPins[0]).not.toHaveProperty("local");
    expect(v.items[0].exactImage).toBeUndefined();
  });

  it("an image with a digest whose tag has moved on is NOT pinned by the digest: the digest could name the newer image's family, the local tag names the very image", async () => {
    const t = build({ apps: [{ ...search, repoDigests: [`getmeili/meilisearch@${D1}`] }] });
    t.box.imageIds.set("getmeili/meilisearch:latest", NEW);
    await t.svc.test(ACTOR, (await plan(t)).id);
    expect(t.box.localTags.get(localRef)).toBe(OLD);
    expect(t.box.exactPins[0]).toMatchObject({ local: localRef });
  });

  it("an app Coolify built from git (its record builds from git) is run from its adopted image: nothing is named", async () => {
    const t = build({ apps: [{ ...web, source: "GIT", image: "webuuid:3f9c2b1e8d7a" }] });
    await t.svc.test(ACTOR, (await plan(t)).id);
    expect(t.box.localTags.size).toBe(0);
    expect(t.box.exactPins[0]).not.toHaveProperty("local");
  });

  it("a tag that cannot be made leaves the item on Coolify with its own code, before any start", async () => {
    const t = moved();
    t.box.failLocalTags.add(localRef);
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(v.items[0]).toMatchObject({ skipped: true, issues: ["image_pin_failed"] });
    expect(t.box.exactPins).toEqual([]);
    expect(t.box.events.some((e) => e.startsWith("tugra-app:start"))).toBe(false);
  });

  it("the record that refuses the local tag (another repository) skips the item before any start", async () => {
    const t = moved();
    t.box.exactAnswer = "refused";
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(v.items[0]).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
    expect(t.box.events.some((e) => e.startsWith("tugra-app:start"))).toBe(false);
  });

  it("the tag stays while Tugra runs the item (it is checked again at the switch and put back when missing) and goes on give-back with the pins", async () => {
    const t = moved();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.localTags.delete(localRef); // something removed it since the test
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(t.box.localTags.get(localRef)).toBe(OLD);
    expect(t.rows.get(p.id)!.coolifySide).toMatchObject({ localTags: [{ id: OLD, tag: localRef }] });
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.localTags.size).toBe(0);
    expect(t.box.imagePins.size).toBe(0);
    expect(t.rows.get(p.id)!.coolifySide).toMatchObject({ localTags: [] });
  });

  it("a tag the box cannot remove stays recorded and the give-back still ends GIVEN_BACK; pressing it again finishes the job", async () => {
    const t = moved();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    t.box.keepLocalTags.add(localRef);
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.localTags.has(localRef)).toBe(true);
    expect(t.rows.get(p.id)!.coolifySide).toMatchObject({ localTags: [{ id: OLD, tag: localRef }] });
  });

  it("the running copy that runs another image id than Coolify's container is named `image`, never the same because the tag text matches", async () => {
    const t = build({ apps: [{ ...search, run: { host: {} } }] });
    t.box.imageIds.set("getmeili/meilisearch:latest", OLD);
    t.box.tugraImageDrift.set("appweb", NEW);
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(v.items[0]).toMatchObject({ skipped: true, issues: expect.arrayContaining(["app_runtime_differs"]), spec: { state: "differs", flags: ["image"] } });
    expect(t.box.tugraRunning.has("appweb")).toBe(false);
  });

  it("a database: a moved tag gets its local tag, the spec is recorded for that image, and a container that comes up on another image id puts everything back, named `image`", async () => {
    const t = withDb({ db: { image: "postgres:18-alpine", imageId: OLD, repoDigests: [] } });
    t.box.imageIds.set("postgres:18-alpine", NEW);
    const dbRef = `localhost/tugra-exact/database-db1:${"5".repeat(12)}`;
    const p = await plan(t);
    const v0 = await t.svc.test(ACTOR, p.id);
    expect(dbItem(v0)).toMatchObject({ exactImage: { via: "local" } });
    expect(t.box.localTags.get(dbRef)).toBe(OLD);
    expect(t.box.exactPins).toContainEqual({ kind: "database", id: "db1", image: "postgres:18-alpine", local: dbRef });
    expect(t.box.runSpecs.get("db1")?.image).toBe(dbRef);
    t.box.tugraImageDrift.set("db1", NEW);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("database_runtime_differs");
    expect(dbItem(v)).toMatchObject({ spec: { state: "differs", flags: ["image"] } });
    expect(t.box.ctrs.get(pg.ctrId)!.running).toBe(true);
  });

  it("a database an earlier takeover already pinned to its local tag is taken over again; a local tag of another image id is not", async () => {
    const dbRef = `localhost/tugra-exact/database-db1:${"5".repeat(12)}`;
    const again = withDb({ db: { image: "postgres:18-alpine", imageId: OLD, repoDigests: [], tugraImage: dbRef } });
    again.box.imageIds.set("postgres:18-alpine", NEW);
    expect(dbItem(await plan(again)).skipped).toBeUndefined();
    const v = await swapOk(again);
    expect(v.status).toBe("SWAPPED");
    expect(dbItem(v)).toMatchObject({ spec: { state: "same" }, verify: { state: "ok" } });
    const other = withDb({ db: { image: "postgres:18-alpine", imageId: OLD, repoDigests: [], tugraImage: `localhost/tugra-exact/database-db1:${"6".repeat(12)}` } });
    expect(dbItem(await plan(other))).toMatchObject({ skipped: true, issues: ["db_image_differs"] });
  });

  it("a database that runs the same image id passes the check", async () => {
    const t = withDb({ db: { image: "postgres:18-alpine", imageId: OLD, repoDigests: [] } });
    t.box.imageIds.set("postgres:18-alpine", NEW);
    const v = await swapOk(t);
    expect(v.status).toBe("SWAPPED");
    expect(dbItem(v)).toMatchObject({ spec: { state: "same" }, verify: { state: "ok" } });
  });
});

// ───────────────────────────── one project's values never reach another app ─────────────────────────────

describe("an imported app never keeps another project's environment values", () => {
  const PGU = "hap14yfrktu3szwm6r5rugd6";
  const RDU = "ws26rmr5nqby960l8s7v0kd4";
  const SECTION_PG = "k60kmns0inotexx30ssmknw0";
  const SECTION_RD = "z8a9f34x7rzukvkqdckbn4y3";
  const yeniPg = `postgres://yeni:ypw@${PGU}:5432/yeni`;
  const yeniRd = `redis://:rpw@${RDU}:6379`;
  const sectionPg = `postgres://sec:spw@${SECTION_PG}:5432/section`;
  const sectionRd = `redis://:spw2@${SECTION_RD}:6379`;
  const yeni: BoxApp = { appId: "appyeni", itemRef: "app:s1:a12j8ae0gs7orcx8o8cil5yy", name: "yeni-api", host: "api.yeni.example.com", ctrId: H("a"), ctrName: "a12j8ae0gs7orcx8o8cil5yy-20261125T101010", image: "a12j8ae0gs7orcx8o8cil5yy:aaa111", run: { env: ["PORT=3000", `DATABASE_URL=${yeniPg}`, `REDIS_URL=${yeniRd}`, "JWT_SECRET=yeni-jwt"] } };
  const section: BoxApp = { appId: "appsec", itemRef: "app:s1:yqg4hpti7433da333516xra3", name: "section-api", host: "api.section.example.com", ctrId: H("b"), ctrName: "yqg4hpti7433da333516xra3-20261125T101010", image: "yqg4hpti7433da333516xra3:bbb222", run: { env: ["PORT=3000", `DATABASE_URL=${sectionPg}`, `REDIS_URL=${sectionRd}`, "JWT_SECRET=section-jwt"] } };
  const pgdb: BoxDb = { dbId: "cmx080vl90scmmp019pecfhfe", itemRef: `database:s1:${PGU}`, name: "yeni-db", engine: "POSTGRES", ctrId: H("c"), ctrName: PGU, image: "postgres:16-alpine", rows: 42 };
  const rddb: BoxDb = { dbId: "cmx080vm10scnmp019pecfhff", itemRef: `database:s1:${RDU}`, name: "yeni-redis", engine: "REDIS", ctrId: H("d"), ctrName: RDU, image: "redis:7", rows: 1 };
  const ownPg = "postgres://yeni:ypw@tugra_db_cmx080vl90scmmp019pecfhfe:5432/yeni";
  const ownRd = "redis://:rpw@tugra_db_cmx080vm10scnmp019pecfhff:6379";
  const world = () => {
    const t = build({ apps: [yeni, section], dbs: [pgdb, rddb] });
    t.box.mentions.add("appyeni");
    t.box.mentions.add("appsec");
    return t;
  };
  const YENI_ENV = { PORT: "3000", JWT_SECRET: "yeni-jwt" };
  const itemOf = (v: { items: TakeoverItemView[] }) => v.items.find((i) => i.itemRef === yeni.itemRef)!;
  const noValues = (t: ReturnType<typeof build>, v: unknown) => {
    for (const text of [JSON.stringify(v), JSON.stringify(t.audit.log.mock.calls), JSON.stringify(t.prisma.coolifyTakeover.update.mock.calls)]) {
      for (const secret of ["ypw", "spw", "rpw", "yeni-jwt", "section-jwt", SECTION_PG, SECTION_RD]) expect(text).not.toContain(secret);
    }
  };

  it("a value that names another project's database is refused by its name: never kept, never overwritten, and the test is blocked", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: sectionPg, REDIS_URL: sectionRd });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = itemOf(v);
    expect(item.skipped).toBe(true);
    expect(item.issues).toEqual(["env_foreign_host"]);
    expect(item.spec).toEqual({ state: "differs", flags: ["env:DATABASE_URL", "env:REDIS_URL"] });
    expect(item.envCarried).toBeUndefined();
    // nothing of it was kept as an allowed change, and the record still holds what it held (the repair is the owner's)
    expect(t.box.appEnv.get("appyeni")).toMatchObject({ DATABASE_URL: sectionPg, REDIS_URL: sectionRd });
    expect(t.box.events.filter((e) => e.startsWith("tugra-app:start") && e.endsWith(":appyeni"))).toEqual([]);
    const audit = t.audit.log.mock.calls.map((c) => c[0] as { action: string; meta?: Record<string, unknown> }).find((c) => c.action === "coolify.takeover.env_foreign")!;
    expect(audit.meta).toEqual({ app: "yeni-api", keys: ["DATABASE_URL", "REDIS_URL"] });
    noValues(t, v);
  });

  it("a key remapped to this takeover's own database stays: kept, named on the item, the app is not skipped", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: ownPg, REDIS_URL: ownRd });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    const item = itemOf(v);
    expect(item.skipped).toBeUndefined();
    expect(item.issues).toBeUndefined();
    expect(t.box.appEnv.get("appyeni")).toMatchObject({ DATABASE_URL: ownPg, REDIS_URL: ownRd });
    const rep = await t.svc.envIntegrity(ACTOR, "srv1");
    expect(rep.foreign).toBe(0);
    expect(rep.apps.find((a) => a.itemRef === yeni.itemRef)!.keys).toEqual(expect.arrayContaining([{ name: "DATABASE_URL", class: "expected" }, { name: "REDIS_URL", class: "expected" }]));
    noValues(t, [v, rep]);
  });

  it("a key that differs and names nothing of this takeover is carried from the app's own Coolify container, like any other", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: ownPg, REDIS_URL: "redis://cache.internal:6379" });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(itemOf(v).skipped).toBeUndefined();
    expect(itemOf(v).envCarried).toContain("REDIS_URL");
    expect(t.box.appEnv.get("appyeni")!.REDIS_URL).toBe(yeniRd);
    expect(t.box.appEnv.get("appyeni")!.DATABASE_URL).toBe(ownPg);
  });

  it("the integrity check names foreign keys (the YeniSes case: values equal to another app's Coolify value), changes nothing and returns no value", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: sectionPg, REDIS_URL: sectionRd, JWT_SECRET: "section-jwt" });
    await plan(t);
    const before = JSON.stringify([...t.box.appEnv]);
    const rep = await t.svc.envIntegrity(ACTOR, "srv1");
    const app = rep.apps.find((a) => a.itemRef === yeni.itemRef)!;
    expect(app.state).toBe("differs");
    expect(app.keys).toEqual([
      { name: "DATABASE_URL", class: "foreign" },
      { name: "JWT_SECRET", class: "foreign" },
      { name: "REDIS_URL", class: "foreign" },
    ]);
    expect(rep).toMatchObject({ foreign: 3, other: 0, unreadable: 0 });
    // the other app is clean, nothing was written, and no script of the read changed the box
    expect(rep.apps.find((a) => a.itemRef === section.itemRef)!.state).toBe("ok");
    expect(JSON.stringify([...t.box.appEnv])).toBe(before);
    expect(t.box.events).toEqual([]);
    noValues(t, rep);
  });

  it("the test blocks on a foreign key even when the carry cannot run, by name", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: yeniPg, REDIS_URL: yeniRd, JWT_SECRET: "section-jwt" });
    (t.box as { carryAppEnv?: unknown }).carryAppEnv = undefined;
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(itemOf(v)).toMatchObject({ skipped: true, issues: ["env_foreign_host"], spec: { state: "differs", flags: ["env:JWT_SECRET"] } });
    expect(itemOf(v).skipped).toBe(true);
    expect(section.itemRef && v.items.find((i) => i.itemRef === section.itemRef)!.skipped).toBeUndefined();
    noValues(t, v);
  });

  it("repair sets foreign keys back to the app's own Coolify values, applies the remap again for this import's own resources, and the check then passes; Try again takes the app up", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: sectionPg, REDIS_URL: sectionRd });
    const p = await plan(t);
    const blocked = await t.svc.test(ACTOR, p.id);
    expect(itemOf(blocked).issues).toEqual(["env_foreign_host"]);
    const r = await t.svc.envRepair(ACTOR, p.id, yeni.itemRef);
    expect(r.repaired).toEqual(["DATABASE_URL", "REDIS_URL"]);
    expect(r.after.state).toBe("differs");
    expect(r.after.keys).toEqual([
      { name: "DATABASE_URL", class: "expected" },
      { name: "REDIS_URL", class: "expected" },
    ]);
    // the values are the app's own (rewritten to its own Tugra databases), never Section's
    expect(t.box.appEnv.get("appyeni")).toMatchObject({ DATABASE_URL: ownPg, REDIS_URL: ownRd });
    expect(t.box.remapCalls).toEqual(["op1"]);
    const audit = t.audit.log.mock.calls.map((c) => c[0] as { action: string; meta?: Record<string, unknown> }).filter((c) => c.action === "coolify.takeover.env_repaired");
    expect(audit.map((a) => a.meta)).toEqual([{ app: "yeni-api", keys: ["DATABASE_URL", "REDIS_URL"] }]);
    // the app is planned again, and the next test passes
    const again = await t.svc.test(ACTOR, p.id);
    expect(itemOf(again).skipped).toBeUndefined();
    expect(itemOf(again).issues).toBeUndefined();
    expect((await t.svc.envIntegrity(ACTOR, "srv1")).foreign).toBe(0);
    noValues(t, [r, again]);
  });

  describe("a neighbour's resource of the same move is another app's too", () => {
    const secdb: BoxDb = { dbId: "cmx0sec00000000000000000a", itemRef: `database:s1:${SECTION_PG}`, name: "section-db", engine: "POSTGRES", ctrId: H("e"), ctrName: SECTION_PG, image: "postgres:16-alpine", rows: 3 };
    const neighbourPg = "postgres://yeni:ypw@tugra_db_cmx0sec00000000000000000a:5432/yeni";
    const twoDbs = () => {
      const t = build({ apps: [yeni, section], dbs: [pgdb, rddb, secdb] });
      t.box.mentions.add("appyeni");
      t.box.mentions.add("appsec");
      return t;
    };

    it("a value naming the host the remap gives ANOTHER app's database is foreign (Coolify's own value for this app names its own), never kept; the integrity check names it", async () => {
      const t = twoDbs();
      t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: neighbourPg, REDIS_URL: ownRd });
      const p = await plan(t);
      const check = await t.svc.envIntegrity(ACTOR, "srv1");
      expect(check.apps.find((a) => a.itemRef === yeni.itemRef)!.keys).toEqual([
        { name: "DATABASE_URL", class: "foreign" },
        { name: "REDIS_URL", class: "expected" },
      ]);
      const v = await t.svc.test(ACTOR, p.id);
      expect(itemOf(v)).toMatchObject({ skipped: true, issues: ["env_foreign_host"], spec: { state: "differs", flags: ["env:DATABASE_URL"] } });
      expect(t.box.appEnv.get("appyeni")!.DATABASE_URL).toBe(neighbourPg);
      for (const text of [JSON.stringify([v, check]), JSON.stringify(t.audit.log.mock.calls)]) for (const secret of ["ypw", "spw", "rpw", "yeni-jwt"]) expect(text).not.toContain(secret);
    });

    it("repair puts the app's own value back even when the remap's undo restores the wrong one: the values are written after the undo and before the new plan", async () => {
      const t = twoDbs();
      t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: neighbourPg, REDIS_URL: ownRd });
      t.box.remapPrior.set("appyeni", { DATABASE_URL: neighbourPg });
      const p = await plan(t);
      const blocked = await t.svc.test(ACTOR, p.id);
      expect(itemOf(blocked).issues).toEqual(["env_foreign_host"]);
      const r = await t.svc.envRepair(ACTOR, p.id, yeni.itemRef);
      expect(r.repaired).toEqual(["DATABASE_URL"]);
      expect(t.box.appEnv.get("appyeni")!.DATABASE_URL).toBe(ownPg);
      expect(r.after.keys).toEqual([
        { name: "DATABASE_URL", class: "expected" },
        { name: "REDIS_URL", class: "expected" },
      ]);
    });
  });

  it("the integrity check is for owners and admins (another team's member cannot tell it exists), says so when nothing is planned, and names an unreadable app, never passing it", async () => {
    const t = world();
    expect(await t.svc.envIntegrity(ACTOR, "srv1")).toMatchObject({ none: true, takeoverId: null, apps: [], foreign: 0, serverName: "edge-box" });
    await plan(t);
    (t.access.teamRole as jest.Mock).mockResolvedValue(Role.ADMIN);
    expect((await t.svc.envIntegrity(ACTOR, "srv1")).none).toBeUndefined();
    t.box.appEnvUnreadable.add("appyeni");
    const rep = await t.svc.envIntegrity(ACTOR, "srv1");
    expect(rep.apps.find((a) => a.itemRef === yeni.itemRef)).toMatchObject({ state: "unreadable", keys: [] });
    expect(rep.unreadable).toBe(1);
    (t.access.teamRole as jest.Mock).mockResolvedValue(null);
    await expect(t.svc.envIntegrity(ACTOR, "srv1")).rejects.toBeInstanceOf(NotFoundException);
  });

  it("repair of a clean app changes nothing; it is owner-only, refuses an unknown app, and a failed remap or write is a named refusal", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: ownPg, REDIS_URL: ownRd });
    const p = await plan(t);
    const r = await t.svc.envRepair(ACTOR, p.id, yeni.itemRef);
    expect(r.repaired).toEqual([]);
    expect(t.box.remapCalls).toEqual([]);
    await expect(t.svc.envRepair(ACTOR, p.id, "app:s1:nothere")).rejects.toBeInstanceOf(NotFoundException);
    (t.access.teamRole as jest.Mock).mockResolvedValue(Role.ADMIN);
    await expect(t.svc.envRepair(ACTOR, p.id, yeni.itemRef)).rejects.toBeInstanceOf(ForbiddenException);
    (t.access.teamRole as jest.Mock).mockResolvedValue(Role.OWNER);
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: sectionPg });
    t.box.failAppEnv.add("appyeni");
    await expect(t.svc.envRepair(ACTOR, p.id, yeni.itemRef)).rejects.toMatchObject({ response: expect.objectContaining({ message: "takeover_env_repair_failed" }) });
    t.box.failAppEnv.delete("appyeni");
    t.box.failRemap = true;
    await expect(t.svc.envRepair(ACTOR, p.id, yeni.itemRef)).rejects.toMatchObject({ response: expect.objectContaining({ message: "takeover_env_repair_failed" }) });
  });

  it("the switch of an app that starts with its database refuses 409 before anything stops when its environment changed to another project's value after the test", async () => {
    const t = world();
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: ownPg, REDIS_URL: ownRd });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(itemOf(v).afterSwitch).toBe(true);
    expect(itemOf(v).skipped).toBeUndefined();
    // the record is changed after the test (an edit, a second import)
    t.box.appEnv.set("appyeni", { ...YENI_ENV, DATABASE_URL: sectionPg, REDIS_URL: ownRd });
    const stopsBefore = t.box.events.filter((e) => e.startsWith("coolify-ctr:stop") || e === "coolify-proxy:stop").length;
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: expect.objectContaining({ message: "takeover_env_foreign_host", app: "yeni-api", flags: "env:DATABASE_URL" }) });
    expect(t.box.events.filter((e) => e.startsWith("coolify-ctr:stop") || e === "coolify-proxy:stop")).toHaveLength(stopsBefore);
    expect((await t.svc.get(ACTOR, p.id)).status).not.toBe("SWAPPING");
    expect(itemOf(await t.svc.get(ACTOR, p.id)).issues).toBeUndefined();
  });
});

describe("a swapped takeover whose Coolify side is gone from the box", () => {
  const sourceOf = (t: ReturnType<typeof build>, id: string) => ((t.rows.get(id)!.coolifySide ?? {}) as { source?: { goneSince?: string; unreadSince?: string } }).source ?? {};
  /** SWAPPED and kept so by a certificate that does not come (the domains themselves passed). */
  const stuck = async (t: ReturnType<typeof build>) => {
    t.box.leWorks = false;
    const v = await swapOk(t);
    expect(v.status).toBe("SWAPPED");
    return v;
  };
  const unreadable = (t: ReturnType<typeof build>) => {
    const exec = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, c: string, ...rest: never[]) => (c.includes("TUGRA_SWAP_STATUS_END") || c.includes("TUGRA_SWAP_END") ? { exitCode: 0, output: "garbage" } : exec(s, c, ...rest));
  };

  it("Coolify's proxy is gone and Tugra's holds the ports: the pass credits the domains and the takeover is VERIFIED through the normal path", async () => {
    const t = build();
    const v = await swapOk(t);
    t.box.coolifyProxyGone = true;
    const after = await t.svc.verify(ACTOR, v.id);
    expect(after.status).toBe("VERIFIED");
    expect(after.failureCode).toBeNull();
    expect(after.items.flatMap((i) => i.domains).map((d) => d.finalCheck)).toEqual(["ok", "ok"]);
  });
  it("while it waits (a certificate that does not come) it is recorded as no longer holding its server, once, with the time", async () => {
    const t = build();
    const v = await stuck(t);
    expect(sourceOf(t, v.id).goneSince).toBeUndefined();
    t.box.coolifyProxyGone = true;
    await t.svc.verify(ACTOR, v.id);
    const first = sourceOf(t, v.id).goneSince;
    expect(typeof first).toBe("string");
    t.box.clock = new Date(t.box.clock.getTime() + 600_000);
    await t.svc.verify(ACTOR, v.id);
    expect(sourceOf(t, v.id).goneSince).toBe(first);
  });
  it("Coolify's proxy still exists, stopped: nothing is recorded, as before (a give-back can still start it)", async () => {
    const t = build();
    const v = await stuck(t);
    await t.svc.verify(ACTOR, v.id);
    await t.svc.sweepFallbacks();
    expect(sourceOf(t, v.id)).toEqual({});
  });
  it("Coolify's proxy is gone but Tugra's does not hold the ports: swap_lost, and the takeover keeps holding its server", async () => {
    const t = build();
    const v = await stuck(t);
    t.box.coolifyProxyGone = true;
    t.box.tugraProxy = { state: "running", published: false };
    expect((await t.svc.verify(ACTOR, v.id)).failureCode).toBe("swap_lost");
    expect(sourceOf(t, v.id).goneSince).toBeUndefined();
  });
  it("Coolify's proxy comes back (recreated): the record is taken back and the takeover holds its server again", async () => {
    const t = build();
    const v = await stuck(t);
    t.box.coolifyProxyGone = true;
    await t.svc.verify(ACTOR, v.id);
    expect(sourceOf(t, v.id).goneSince).toBeDefined();
    t.box.coolifyProxyGone = false;
    await t.svc.verify(ACTOR, v.id);
    expect(sourceOf(t, v.id).goneSince).toBeUndefined();
  });
  it("a box that cannot be read is never proof: nothing is recorded as gone, however long it lasts", async () => {
    const t = build();
    const v = await stuck(t);
    t.box.coolifyProxyGone = true;
    unreadable(t);
    for (let i = 0; i < 3; i++) {
      t.box.clock = new Date(t.box.clock.getTime() + 3_600_000);
      await t.svc.verify(ACTOR, v.id);
    }
    expect(sourceOf(t, v.id).goneSince).toBeUndefined();
  });
  it("a box unreadable for a short while says nothing; unreadable for long, the owner sees source_unreadable (audited once), and a readable pass clears it", async () => {
    const t = build();
    const v = await stuck(t);
    unreadable(t);
    expect((await t.svc.verify(ACTOR, v.id)).failureCode ?? null).toBeNull();
    t.box.clock = new Date(t.box.clock.getTime() + 10 * 60_000);
    expect((await t.svc.verify(ACTOR, v.id)).failureCode ?? null).toBeNull();
    t.box.clock = new Date(t.box.clock.getTime() + 25 * 60_000);
    const late = await t.svc.verify(ACTOR, v.id);
    expect(late.status).toBe("SWAPPED");
    expect(late.failureCode).toBe("source_unreadable");
    expect(late.items.flatMap((i) => i.domains).every((d) => d.finalCheck === "pending")).toBe(true);
    await t.svc.verify(ACTOR, v.id);
    expect(t.audit.log.mock.calls.filter((c) => (c[0] as { meta?: { failure?: string } }).meta?.failure === "source_unreadable")).toHaveLength(1);
    t.box.exec = Object.getPrototypeOf(t.box).exec.bind(t.box);
    t.box.leWorks = true;
    const back = await t.svc.verify(ACTOR, v.id);
    expect(back.failureCode ?? null).toBeNull();
    expect(sourceOf(t, v.id).unreadSince).toBeUndefined();
  });
  it("the timer does the same for a SWAPPED row nobody presses a button for", async () => {
    const t = build();
    const v = await stuck(t);
    t.box.coolifyProxyGone = true;
    await t.svc.sweepFallbacks();
    expect(sourceOf(t, v.id).goneSince).toBeDefined();
  });
  it("a read of the box that is refused (the lease is lost) is an unreadable box, never proof that Coolify's side is gone", async () => {
    const t = build();
    const v = await stuck(t);
    t.box.coolifyProxyGone = true;
    const exec = t.box.exec.bind(t.box);
    let refused = false;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      if (!refused && c.includes("TUGRA_SWAP_STATUS_END")) {
        refused = true;
        throw new RunLeaseLostError("run1");
      }
      return exec(s, c, ...rest);
    };
    await t.svc.verify(ACTOR, v.id);
    expect(refused).toBe(true);
    expect(sourceOf(t, v.id).goneSince).toBeUndefined();
    expect(sourceOf(t, v.id).unreadSince).toBeDefined();
  });
  it("the order the pass writes keeps the takeover in flight at the very moment Coolify's certificate is taken away, and while it waits", async () => {
    const t = build();
    t.box.leWorks = false;
    const exec = t.box.exec.bind(t.box);
    const sleep = t.box.sleep.bind(t.box);
    const openAt = (): boolean => hasOpenCertOrder([...t.rows.values()][0]?.items, t.box.clock.getTime());
    const removals: boolean[] = [];
    const waits: boolean[] = [];
    let ordered = false;
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      if (c.includes("TUGRA_IP_FALLBACK_REMOVED")) {
        removals.push(openAt()); // read from what is persisted, before the box is told to take the certificate away
        ordered = true;
      }
      return exec(s, c, ...rest);
    };
    t.box.sleep = async () => {
      if (ordered) waits.push(openAt());
      return sleep();
    };
    const v = await swapOk(t);
    await t.svc.verify(ACTOR, v.id);
    expect(removals.length).toBeGreaterThan(0);
    expect(removals.every(Boolean)).toBe(true);
    expect(waits.length).toBeGreaterThan(0);
    expect(waits.every(Boolean)).toBe(true);
  });
  it("with several domains each order is persisted before its own certificate goes: the one ordered second is open when it is taken away", async () => {
    const t = build();
    t.box.leWorks = false;
    const exec = t.box.exec.bind(t.box);
    const hostsOpen = (): string[] => {
      const items = ([...t.rows.values()][0]?.items ?? []) as { certOrders?: Record<string, string[]> }[];
      return items.flatMap((i) => Object.keys(i.certOrders ?? {}));
    };
    const taken: { host: string; persisted: string[] }[] = [];
    t.box.exec = async (s: string, c: string, ...rest: never[]) => {
      if (c.includes("TUGRA_IP_FALLBACK_REMOVED")) taken.push({ host: ["web.example.com", "api.example.com"].find((h) => c.includes(`fb-${h.replace(/[^a-z0-9]/g, "-")}.crt`)) ?? "", persisted: hostsOpen() });
      return exec(s, c, ...rest);
    };
    const v = await swapOk(t);
    await t.svc.verify(ACTOR, v.id);
    const ordersTaken = taken.filter((x) => x.host);
    expect(new Set(ordersTaken.map((x) => x.host)).size).toBeGreaterThan(1);
    for (const x of ordersTaken) expect(x.persisted).toContain(x.host);
  });
});
