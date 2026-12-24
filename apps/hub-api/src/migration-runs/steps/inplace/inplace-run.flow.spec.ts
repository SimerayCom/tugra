import { ConflictException, ForbiddenException } from "@nestjs/common";
import { Role } from "@prisma/client";
import { CoolifyInPlaceService } from "../../../coolify-inplace/coolify-inplace.service";
import { Box, H, type BoxApp, type BoxDb, type BoxService } from "../../../coolify-inplace/inplace-box";
import type { RunSnapshot, StepContext, StepSnapshot } from "../../core/run-contract";
import { RunLeaseLostError, StepFailure, EMPTY_STEP_EVIDENCE } from "../../core/run-contract";
import { InPlaceCutover } from "../cutover/inplace-cutover";
import { InPlaceRunSteps } from "./inplace-run.steps";
import { CUTOVER_FAILURE, INPLACE_RUN_CODES, dbFailureParams, inPlaceSuite, isInPlaceRun, refusalOf } from "./inplace-run-logic";
import { TAKEOVER_FAILURE_CODES } from "@tugra/shared";

const RUN = "run1";
const web: BoxApp = { appId: "appweb", itemRef: "app:s1:webuuid", name: "web", host: "web.example.com", ctrId: H("a"), ctrName: "webuuid-20261125T101010", image: "webuuid:aaa111" };
const data: BoxApp = { appId: "appdb", itemRef: "app:s1:dbuuid", name: "api", host: "api.example.com", ctrId: H("b"), ctrName: "dbuuid-20261125T101010", image: "dbuuid:bbb222", mounts: [{ type: "volume", source: "dbuuid-data", dest: "/data", rw: true }], volumes: [{ name: "data", path: "/data" }] };

/** The real takeover service over the fake box, with just enough of a table (rows by id, found by run id). */
function rig(o: { role?: Role | null; apps?: BoxApp[]; services?: BoxService[] } = {}) {
  const box = new Box();
  for (const a of o.apps ?? [web, data]) box.add(a);
  for (const v of o.services ?? []) box.addService(v);
  const rows = new Map<string, Record<string, unknown>>();
  let n = 0;
  const view = (r: Record<string, unknown>) => ({ ...r, createdAt: new Date(`2026-11-26T10:00:0${r.seq}Z`), finishedAt: null });
  const prisma = {
    coolifyTakeover: {
      create: jest.fn(async ({ data: d }: { data: Record<string, unknown> }) => {
        const id = `tk${(n += 1)}`;
        rows.set(id, JSON.parse(JSON.stringify({ id, seq: n, failureCode: null, tempPort: null, sessionId: null, runId: null, ...d })));
        return view(rows.get(id)!);
      }),
      update: jest.fn(async ({ where, data: d }: { where: { id: string }; data: Record<string, unknown> }) => {
        Object.assign(rows.get(where.id)!, JSON.parse(JSON.stringify(d)));
        return view(rows.get(where.id)!);
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (rows.has(where.id) ? view(rows.get(where.id)!) : null)),
      findFirst: jest.fn(async ({ where }: { where: { runId: string } }) => {
        const hit = [...rows.values()].filter((r) => r.runId === where.runId).sort((a, b) => (b.seq as number) - (a.seq as number))[0];
        return hit ? view(hit) : null;
      }),
      findMany: jest.fn(async () => []),
    },
  };
  const access = { teamRole: jest.fn(async () => (o.role === undefined ? Role.OWNER : o.role)) };
  const audit = { log: jest.fn(async () => undefined) };
  const svc = new CoolifyInPlaceService(prisma as never, access as never, audit as never, box);
  return { box, svc, rows, audit, access };
}

interface SwapRec {
  state: string;
  coolifyProxy: unknown;
  tugraProxyBindBefore: string;
  liveAt: Date | null;
}
function fakeWorld() {
  const swaps = new Map<string, SwapRec & { id: string; runId: string; serverId: string }>();
  return {
    swaps,
    getSwap: jest.fn(async (runId: string, serverId: string) => swaps.get(`${runId}:${serverId}`) ?? null),
    createSwap: jest.fn(async (runId: string, serverId: string, snap: unknown, bind: string) => {
      const r = { id: `sw${swaps.size + 1}`, runId, serverId, state: "PLANNED", coolifyProxy: snap, tugraProxyBindBefore: bind, liveAt: null };
      swaps.set(`${runId}:${serverId}`, r);
      return r;
    }),
    setSwapState: jest.fn(async (runId: string, serverId: string, from: readonly string[], to: string) => {
      const r = swaps.get(`${runId}:${serverId}`);
      if (!r || !from.includes(r.state)) return false;
      r.state = to;
      if (to === "LIVE") r.liveAt = new Date();
      return true;
    }),
  };
}

const step = (over: Partial<StepSnapshot> = {}): StepSnapshot => ({ key: "CUTOVER", status: "RUNNING", attempt: 1, gate: null, approval: null, inputHash: null, progress: null, compensation: null, evidence: EMPTY_STEP_EVIDENCE, wait: null, notBefore: null, ...over });

function ctxOf(over: { run?: Partial<RunSnapshot>; step?: Partial<StepSnapshot>; verify?: Partial<StepSnapshot>; now?: Date; trigger?: string } = {}) {
  const comp: Record<string, unknown> = { ...(over.step?.compensation ?? {}) };
  const patches: Array<Record<string, unknown>> = [];
  const events: string[] = [];
  const clock = { now: over.now ?? new Date("2026-11-26T10:00:00Z") };
  const run = { id: RUN, teamId: "team1", actorId: "u1", targetServerId: "srv1", serverMap: {}, topology: "swap-proxy", inPlace: true, mode: "copy", opId: "op1", options: {}, freezeStartedAt: null, freezeEndedAt: null, ponrAt: null, ...over.run } as unknown as RunSnapshot;
  const ctx = {
    run,
    step: step({ ...over.step, compensation: comp }),
    actor: { userId: "u1" },
    bootId: "b",
    trigger: over.trigger ?? "tick",
    dryRun: false,
    approval: null,
    signal: new AbortController().signal,
    targetServerIds: ["srv1"],
    now: () => clock.now,
    targetFor: () => "srv1",
    stepState: (k: string) => (k === "VERIFY" ? step({ key: "VERIFY", status: "PASSED", approval: { at: "2026-11-26T09:59:00Z", expiresAt: "2026-11-26T10:29:00Z", byUserId: "u1", boundHash: "x", acks: [], acceptDataRisk: false, confirmName: "edge-box" } as never, ...over.verify }) : step()),
    assertLease: jest.fn(async () => undefined),
    emit: jest.fn(async (e: { code: string }) => void events.push(e.code)),
    setProgress: jest.fn(async () => undefined),
    recordCompensation: jest.fn(async (p: Record<string, unknown>) => void Object.assign(comp, p)),
    patchRun: jest.fn(async (p: Record<string, unknown>) => void patches.push(p)),
    markPonr: jest.fn(async () => new Date()),
  } as unknown as StepContext;
  return { ctx, comp, patches, events, clock };
}

function steps(r: ReturnType<typeof rig>) {
  const world = fakeWorld();
  const dark = new InPlaceRunSteps(r.svc);
  const cut = new InPlaceCutover(r.svc, world as never);
  return { dark, cut, world };
}

/** Runs the whole DEPLOY_DARK act (plan + test) and returns what the step would do. */
const prepare = (s: ReturnType<typeof steps>, c: ReturnType<typeof ctxOf>) => s.dark.act(c.ctx);

describe("isInPlaceRun", () => {
  it("needs both the campaign's flag and the same-machine swap topology", () => {
    expect(isInPlaceRun({ inPlace: true, topology: "swap-proxy" })).toBe(true);
    expect(isInPlaceRun({ inPlace: true, topology: "two-box" })).toBe(false);
    expect(isInPlaceRun({ inPlace: false, topology: "swap-proxy" })).toBe(false);
    expect(isInPlaceRun({ topology: "swap-proxy" })).toBe(false);
  });
});

describe("DEPLOY_DARK of an in-place run", () => {
  it("plans a takeover linked to the run (no data copy, no build) and tests it on the dark proxy", async () => {
    const r = rig();
    const s = steps(r);
    const c = ctxOf();
    expect(await prepare(s, c)).toEqual({ outcome: "done" });
    const row = [...r.rows.values()][0];
    expect(row.runId).toBe(RUN);
    expect(row.status).toBe("TESTING");
    expect(c.comp.inPlace).toBe(true);
    // the box never published a port and nothing was removed or copied: only Tugra's proxy started dark and images were tagged
    expect(r.box.proxyBinds).toEqual(["none"]);
    // (reading Coolify's unknown-host page to stdout, to see whether it can be carried, writes nothing anywhere)
    expect(r.box.scripts.some((x) => /docker (rm|rmi|volume rm|system prune|cp)\b/.test(x.split("docker cp coolify-proxy-error-pages:/www/503.html - ").join("")))).toBe(false);
    expect(s.dark.postGate(await s.dark.state(c.ctx)).passed).toBe(true);
  });
  it("a host Coolify's proxy serves from its own file keeps DEPLOY_DARK from passing, named on the page; options the owner added are named as a warning", async () => {
    const r = rig();
    r.box.proxyCfg = ["TUGRA_IP_PXCFG|flag|--entrypoints.https.forwardedheaders.trustedips", "TUGRA_IP_PXCFG|file|nas.yaml|yaml", "TUGRA_IP_PXCFG|line|nas.yaml|http:", "TUGRA_IP_PXCFG|line|nas.yaml|  routers:", "TUGRA_IP_PXCFG|line|nas.yaml|    nas:", "TUGRA_IP_PXCFG|line|nas.yaml|      rule: Host(`nas.example.com`)", "TUGRA_IP_PXCFG_END"].join("\n");
    const s = steps(r);
    const c = ctxOf();
    // the step fails with the proxy sentence (not the generic post-gate failure), and the page keeps the lines
    await expect(prepare(s, c)).rejects.toMatchObject({ code: "deploy-dark.inplace-proxy-routes", params: { files: "nas.yaml (nas.example.com)" }, retryable: true });
    const gate = s.dark.postGate(await s.dark.state(c.ctx));
    expect(gate.passed).toBe(false);
    expect(gate.checks.filter((x) => x.id.startsWith("deploy-dark.inplace-proxy")).map((x) => [x.code, x.status, x.params])).toEqual([
      ["deploy-dark.inplace-proxy-routes", "fail", { files: "nas.yaml (nas.example.com)" }],
      ["deploy-dark.inplace-proxy-flags", "warn", { flags: "--entrypoints.https.forwardedheaders.trustedips" }],
    ]);
  });
  it("carries the owner's rebuild choice into the takeover: those apps are built with Tugra and verified, the others reuse Coolify's image", async () => {
    const r = rig();
    const s = steps(r);
    const c = ctxOf({ run: { options: { rebuild: ["app:s1:webuuid"] } as never } });
    expect(await prepare(s, c)).toMatchObject({ outcome: expect.stringMatching(/done|continue/) });
    const st = await s.dark.state(c.ctx);
    expect(st?.items.map((i) => [i.itemRef, i.buildMode])).toEqual(expect.arrayContaining([["app:s1:webuuid", "rebuild-verify"]]));
    expect(st?.items.filter((i) => i.buildMode === "reuse-image").length).toBe((st?.items.length ?? 0) - 1);
  });
  it("without a choice nothing is built", async () => {
    const r = rig();
    const s = steps(r);
    const c = ctxOf();
    await prepare(s, c);
    expect((await s.dark.state(c.ctx))?.items.every((i) => i.buildMode === "reuse-image")).toBe(true);
  });
  it("the run's own hold on the server does not make the server busy, another holder does", async () => {
    const r = rig();
    const s = steps(r);
    await prepare(s, ctxOf());
    expect(r.box.busyExcept).toEqual([RUN]);
    const r2 = rig();
    r2.box.busy = true;
    await expect(prepare(steps(r2), ctxOf())).rejects.toMatchObject({ code: "deploy-dark.inplace-server-busy", retryable: true });
  });
  it("is the team owner's alone: another role fails with its own code and nothing reached the box", async () => {
    const r = rig({ role: Role.ADMIN });
    await expect(prepare(steps(r), ctxOf())).rejects.toMatchObject({ code: "deploy-dark.inplace-owner-only", retryable: false });
    expect(r.box.scripts).toEqual([]);
  });
  it("refuses with a code when the server is the Coolify control plane box", async () => {
    const r = rig();
    r.box.controlPlane = "ghcr.io/coollabsio/coolify:4.7.8";
    const err = await prepare(steps(r), ctxOf()).catch((e) => e);
    expect(err).toBeInstanceOf(StepFailure);
    expect(err.code).toBe("deploy-dark.inplace-refused");
    expect(err.params.reason).toBe("takeover-control-plane");
  });
  it("a domain that answers differently through Tugra is tested again for a while, then fails the step, retryable, naming the host and the app", async () => {
    const r = rig();
    const s = steps(r);
    r.box.differs.add("web.example.com");
    // inside the window the step waits and the poll loop calls it again
    expect(await prepare(s, ctxOf())).toMatchObject({ outcome: "continue" });
    r.box.clock = new Date(r.box.clock.getTime() + 4 * 60_000);
    await expect(prepare(s, ctxOf())).rejects.toMatchObject({ code: "deploy-dark.inplace-test-failed", params: { host: "web.example.com", app: "web", reason: "content_differs", coolifyStatus: 200, tugraStatus: 200, coolifyLocation: null }, retryable: true });
    // what each side answered is on the takeover's item, for the page
    const web = (await s.dark.state(ctxOf().ctx))!.items.find((i) => i.name === "web")!;
    expect(web.domains[0].check).toMatchObject({ reason: "content_differs", coolify: { status: 200 }, tugra: { status: 200 } });
  });
  it("an app that answers 502 while it is still booting passes once it is ready: the step never fails on the first look", async () => {
    const r = rig();
    const s = steps(r);
    r.box.booting.set("appweb", 3);
    r.box.warm.set("web.example.com", 4);
    let out = await prepare(s, ctxOf());
    for (let n = 0; n < 6 && out.outcome === "continue"; n++) out = await prepare(s, ctxOf());
    expect(out).toEqual({ outcome: "done" });
  });
  it("a probe that could not run fails retryably, never a pass", async () => {
    const r = rig();
    r.box.noCurl = true;
    await expect(prepare(steps(r), ctxOf())).rejects.toMatchObject({ code: "deploy-dark.inplace-probe-unavailable", retryable: true });
  });
  it("a retry after the owner fixed the app tests the same takeover again instead of planning a second one", async () => {
    const r = rig();
    const s = steps(r);
    r.box.differs.add("web.example.com");
    await prepare(s, ctxOf()).catch(() => undefined);
    r.box.differs.delete("web.example.com");
    expect(await prepare(s, ctxOf())).toEqual({ outcome: "done" });
    expect(r.rows.size).toBe(1);
  });
  it("a lost lease is never turned into a step failure", async () => {
    const r = rig();
    const c = ctxOf();
    (c.ctx.assertLease as jest.Mock).mockRejectedValueOnce(new RunLeaseLostError(RUN));
    await expect(prepare(steps(r), c)).rejects.toBeInstanceOf(RunLeaseLostError);
  });
  it("abort gives the server back: Tugra's proxy stops and Coolify serves as before; a second abort has nothing to do", async () => {
    const r = rig();
    const s = steps(r);
    const c = ctxOf();
    await prepare(s, c);
    expect(await s.dark.compensate(c.ctx, "abort")).toEqual({ outcome: "done" });
    expect(r.box.tugraProxy.published).toBe(false);
    expect(r.box.coolifyProxy.running).toBe(true);
    expect((await s.dark.state(c.ctx))?.status).toBe("GIVEN_BACK");
    expect(await s.dark.compensate(c.ctx, "abort")).toEqual({ outcome: "done" });
    expect(await s.dark.compensate(c.ctx, "cleanup")).toEqual({ outcome: "nothing-to-do" });
  });
  it("abort with no takeover ever planned has nothing to undo", async () => {
    const s = steps(rig());
    expect(await s.dark.compensate(ctxOf().ctx, "abort")).toEqual({ outcome: "nothing-to-do" });
  });
});

describe("what on the box would be left without its address or its database, in the run", () => {
  it("a Coolify app outside the move that serves a domain stops DEPLOY_DARK by name (fixable, retryable); VERIFY shows it as a block no acknowledgement clears", async () => {
    const r = rig();
    r.box.strangers.push({ name: "otherapp-20261125T101010", routed: true });
    const s = steps(r);
    const c = ctxOf();
    await expect(prepare(s, c)).rejects.toMatchObject({ code: "deploy-dark.inplace-box-blocked", params: { name: "otherapp-20261125T101010", why: "not_moved", count: "1" }, retryable: true });
    const suite = s.dark.review(await s.dark.state(c.ctx)).suite;
    const box = suite.find((x) => x.checkId === "inplace-box");
    expect(box).toMatchObject({ status: "fail", code: "verify.inplace-box-blocked", params: { name: "otherapp-20261125T101010", why: "not_moved" } });
    expect((box as { ackable?: boolean }).ackable).toBeUndefined();
    // the owner stops it in Coolify: Try again passes
    r.box.strangers = [];
    expect(await prepare(s, c)).toEqual({ outcome: "done" });
  });
  it("refusalOf says a box block and a pin refusal with their own codes and the names (never the raw reason when it is unknown)", () => {
    const e = new ConflictException({ statusCode: 409, message: "takeover_box_blocked", code: "takeover_box_blocked", container: "reporting-cron", reason: "uses_moved_db", count: 2 });
    expect(refusalOf("cutover", e)).toEqual({ code: "cutover.inplace-box-blocked", params: { name: "reporting-cron", why: "uses_moved_db", count: "2" }, retryable: true });
    expect(refusalOf("deploy-dark", e)?.code).toBe("deploy-dark.inplace-box-blocked");
    const odd = new ConflictException({ statusCode: 409, message: "takeover_box_blocked", code: "takeover_box_blocked", container: "x", reason: "<script>" });
    expect(refusalOf("cutover", odd)?.params.why).toBe("unreadable");
    const pin = new ConflictException({ statusCode: 409, message: "takeover_volume_pin", code: "takeover_volume_pin", app: "api" });
    expect(refusalOf("cutover", pin)).toEqual({ code: "cutover.inplace-volume-pin", params: { app: "api" }, retryable: true });
    const img = new ConflictException({ statusCode: 409, message: "takeover_image_pin", code: "takeover_image_pin", app: "api", image: "minio/minio:RELEASE.2025" });
    expect(refusalOf("cutover", img)).toEqual({ code: "cutover.inplace-image-pin", params: { app: "api", image: "minio/minio:RELEASE.2025" }, retryable: true });
    expect(refusalOf("deploy-dark", img)?.code).toBe("deploy-dark.inplace-image-pin");
  });
  it("every new failure of the switch has its run code", () => {
    expect(CUTOVER_FAILURE.exclusive_gone).toBe("cutover.inplace-exclusive-gone");
    expect(CUTOVER_FAILURE.volume_in_use).toBe("cutover.inplace-volume-in-use");
    expect(CUTOVER_FAILURE.guard_failed).toBe("cutover.inplace-guard-failed");
    expect(CUTOVER_FAILURE.give_back_unproven).toBe("cutover.inplace-give-back-unproven");
  });
});

describe("VERIFY of an in-place run", () => {
  it("shows the dark test as the review: passing domains pass, an exclusive app is a warning, nothing blocks", async () => {
    const r = rig();
    const s = steps(r);
    const c = ctxOf();
    await prepare(s, c);
    const review = s.dark.review(await s.dark.state(c.ctx));
    expect(review.planHash).toBe("inplace:tk1");
    // every domain the takeover serves is named in the review, the exclusive app's too (it is only checked after the switch)
    expect(review.hosts).toEqual(["api.example.com", "web.example.com"]);
    expect(review.suite.map((x) => [x.code, x.status])).toEqual([
      // the app tested next to Coolify's copy is named: work it does on its own would run twice until the switch
      ["verify.inplace-box-warning", "warn"],
      // the app tested beside Coolify's copy was read back and runs exactly like it
      ["verify.inplace-app-runtime-same", "pass"],
      ["verify.inplace-domain-checked", "pass"],
      ["verify.inplace-switched", "warn"],
    ]);
    expect(review.suite[0].params).toMatchObject({ why: "tested_alongside", name: "web" });
  });
  it("an app left out of the takeover that has a domain must be accepted by name; an old plan's app without a domain is no longer harmless: the review says it is switched with the others", () => {
    const suite = inPlaceSuite({
      id: "tk1",
      status: "TESTING",
      failureCode: null,
      items: [
        { itemRef: "app:s1:a", name: "lost", buildMode: "reuse-image", skipped: true, issues: ["volume_unmapped"], domains: [] },
        { itemRef: "app:s1:b", name: "worker", buildMode: "reuse-image", skipped: true, issues: ["no_domain"], domains: [] },
      ],
      gate: { ok: true },
      pending: 0,
      certWorkLeft: false,
      verified: false,
      proxy: {} as never,
      bindBefore: "public",
    });
    expect(suite.map((x) => [x.code, x.status, x.ackable ?? false])).toEqual([
      ["verify.inplace-app-left-out", "fail", true],
      ["verify.inplace-app-worker", "warn", false],
    ]);
  });
  it("an app with no domain that takes part is shown as switched with the others and checked by its container, never as an untested domain", () => {
    const suite = inPlaceSuite({
      id: "tk1",
      status: "TESTING",
      failureCode: null,
      items: [
        { itemRef: "app:s1:b", name: "worker", buildMode: "reuse-image", afterSwitch: true, ready: "pending", domains: [] },
        { itemRef: "app:s1:c", name: "web", buildMode: "reuse-image", domains: [{ host: "a.example.com", tempCheck: "ok", finalCheck: "pending", cert: "pending" }] },
      ],
      gate: { ok: true },
      pending: 0,
      certWorkLeft: false,
      verified: false,
      proxy: {} as never,
      bindBefore: "public",
    });
    expect(suite.map((x) => [x.code, x.status, x.ackable ?? false])).toEqual([
      ["verify.inplace-app-worker", "warn", false],
      ["verify.inplace-domain-checked", "pass", false],
    ]);
    // no check of it can be a "left out" that a click accepts
    expect(suite.some((x) => x.code === "verify.inplace-app-left-out")).toBe(false);
  });
  it("a database and an app that starts after it are shown as warnings (checked after the switch), never as untested failures", () => {
    const base = { id: "tk1", status: "TESTING" as const, failureCode: null, gate: { ok: true as const }, pending: 0, certWorkLeft: false, verified: false, proxy: {} as never, bindBefore: "public" };
    const suite = inPlaceSuite({
      ...base,
      items: [
        { itemRef: "database:s:d", name: "main", kind: "database", buildMode: "reuse-image", exclusive: true, verify: { level: "counts", state: "pending" }, domains: [] },
        { itemRef: "app:s:a", name: "web", buildMode: "reuse-image", afterSwitch: true, domains: [{ host: "a.example.com", tempCheck: "pending", finalCheck: "pending", cert: "pending" }] },
      ],
    });
    expect(suite.map((x) => [x.code, x.status])).toEqual([
      ["verify.inplace-database", "warn"],
      ["verify.inplace-after-switch", "warn"],
    ]);
  });
  it("a service says what is not carried until its containers were compared, then names what differs per container (a warning); a rebuilt app says it is not compared", () => {
    const base = { id: "tk1", status: "TESTING" as const, failureCode: null, gate: { ok: true as const }, pending: 0, certWorkLeft: false, verified: false, proxy: {} as never, bindBefore: "public" };
    const svc = (members: Array<{ name: string; ready: "pending" | "ok"; spec?: { state: "same" | "differs" | "unreadable"; flags?: string[] } }>) => ({ itemRef: "service:s:b", name: "blog", kind: "service" as const, buildMode: "reuse-image" as const, exclusive: true, members, domains: [] });
    const codes = (items: unknown[]) => inPlaceSuite({ ...base, items: items as never }).filter((x) => x.checkId === "inplace-service-spec" || x.checkId === "inplace-app-spec").map((x) => [x.code, x.status, x.params ?? {}]);
    expect(codes([svc([{ name: "ghost", ready: "pending" }])])).toEqual([["verify.inplace-service-runtime", "warn", { app: "blog" }]]);
    expect(codes([svc([{ name: "ghost", ready: "ok", spec: { state: "same" } }])])).toEqual([["verify.inplace-service-runtime-same", "pass", { app: "blog" }]]);
    expect(codes([svc([{ name: "db", ready: "ok", spec: { state: "same" } }, { name: "ghost", ready: "ok", spec: { state: "differs", flags: ["cap-add", "env:SERVICE_URL_GHOST"] } }])])).toEqual([["verify.inplace-service-runtime-differs", "warn", { app: "blog", flags: "ghost: cap-add, env:SERVICE_URL_GHOST" }]]);
    expect(codes([{ itemRef: "app:s:a", name: "web", buildMode: "rebuild-verify", domains: [{ host: "a.example.com", tempCheck: "ok", finalCheck: "pending", cert: "pending" }] }])).toEqual([["verify.inplace-app-rebuild-runtime", "warn", { app: "web" }]]);
  });
  it("a failed domain blocks and nobody may accept it; no takeover or a takeover past its test blocks too", () => {
    const base = { id: "tk1", failureCode: null, gate: { ok: false as const, code: "test_failed" as const }, pending: 0, certWorkLeft: false, verified: false, proxy: {} as never, bindBefore: "public" };
    const failed = inPlaceSuite({ ...base, status: "TESTING", items: [{ itemRef: "x", name: "web", buildMode: "reuse-image", domains: [{ host: "a.example.com", tempCheck: "failed", finalCheck: "pending", cert: "pending" }] }] });
    expect(failed.map((x) => [x.code, x.status, x.ackable ?? false])).toEqual([["verify.inplace-domain-failed", "fail", false]]);
    expect(inPlaceSuite(null).map((x) => x.code)).toEqual(["verify.inplace-no-takeover"]);
    expect(inPlaceSuite({ ...base, status: "SWAPPED", items: [] }).map((x) => x.code)).toEqual(["verify.inplace-not-tested"]);
  });
});

describe("CUTOVER of an in-place run", () => {
  async function ready() {
    const r = rig();
    const s = steps(r);
    await prepare(s, ctxOf());
    return { r, s };
  }
  const obsOf = async (s: ReturnType<typeof steps>, c: ReturnType<typeof ctxOf>) => ({ opId: "op1", servers: [{ serverId: "srv1", name: "edge-box", acmeEmailOk: true }], swap: (await s.world.getSwap(RUN, "srv1")) as never, inPlace: await s.cut.state(c.ctx) });

  it("takes the ports after the approval, then waits for a new certificate per domain and ends VERIFIED; the swap record mirrors it", async () => {
    const { r, s } = await ready();
    const c = ctxOf();
    const pre = s.cut.preGate(c.ctx, await obsOf(s, c));
    expect(pre.passed).toBe(true);
    // first tick: the swap, then one verify pass that takes Coolify's fallback away and waits for the new certificate
    const res = await s.cut.act(c.ctx, await obsOf(s, c));
    expect(res.outcome).toBe("done");
    expect(r.box.tugraProxy).toEqual({ state: "running", published: true });
    expect(r.box.coolifyProxy.running).toBe(false);
    expect(r.box.leIssued.has("web.example.com")).toBe(true);
    expect((await s.world.getSwap(RUN, "srv1"))?.state).toBe("LIVE");
    expect(c.comp.inPlaceSwapAt).toBeDefined();
    expect(c.patches.map((p) => Object.keys(p)[0])).toEqual(["freezeStartedAt", "freezeEndedAt"]);
    expect(s.cut.postGate(await obsOf(s, c)).passed).toBe(true);
    // the swap went through the run's actor and never skipped the typed names: the run's approval was already given
    expect(r.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.swap", meta: expect.objectContaining({ runId: RUN }) }));
  });
  it("does not take the ports without a valid approval or without a passed test", async () => {
    const { s } = await ready();
    const noApproval = ctxOf({ verify: { status: "WAITING_APPROVAL", approval: null } });
    expect(s.cut.preGate(noApproval.ctx, await obsOf(s, noApproval)).passed).toBe(false);
    const expired = ctxOf({ now: new Date("2026-11-26T11:00:00Z") });
    const g = s.cut.preGate(expired.ctx, await obsOf(s, expired));
    expect(g.checks.find((x) => x.id === "cutover.approval")?.status).toBe("fail");
    const fresh = rig();
    const s2 = steps(fresh);
    const c = ctxOf();
    await expect(s2.cut.act(c.ctx, { opId: "op1", servers: [], swap: null, inPlace: null })).rejects.toMatchObject({ code: "cutover.inplace-not-tested" });
    expect(fresh.box.proxyBinds).toEqual([]);
  });
  it("needs the server's ACME email before Coolify's proxy is touched", async () => {
    const { s } = await ready();
    const c = ctxOf();
    const obs = { ...(await obsOf(s, c)), servers: [{ serverId: "srv1", name: "edge-box", acmeEmailOk: false }] };
    const g = s.cut.preGate(c.ctx, obs);
    expect(g.passed).toBe(false);
    expect(g.checks.find((x) => x.id === "cutover.acme-email")?.ownerInput).toBe("acmeEmail");
  });
  it("a switch that fails before the ports change puts everything back and fails the step with the takeover's own code", async () => {
    const { r, s } = await ready();
    r.box.failProxyStop = true;
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-swap-stop-failed", retryable: true });
    expect(r.box.coolifyProxy.running).toBe(true);
    expect((await s.world.getSwap(RUN, "srv1"))?.state).toBe("REVERSED");
  });
  it("after a clean put-back the owner can retry: the takeover is tested again and the ports are taken with the approval still standing", async () => {
    const { r, s } = await ready();
    r.box.failProxyStop = true;
    const first = ctxOf();
    await expect(s.cut.act(first.ctx, await obsOf(s, first))).rejects.toMatchObject({ retryable: true });
    expect(r.box.tugraProxy.published).toBe(false);
    r.box.failProxyStop = false;
    const retry = ctxOf({ trigger: "retry" });
    const res = await s.cut.act(retry.ctx, await obsOf(s, retry));
    expect(res.outcome).toBe("done");
    expect(r.box.tugraProxy).toEqual({ state: "running", published: true });
    expect(r.box.coolifyProxy.running).toBe(false);
    expect((await s.world.getSwap(RUN, "srv1"))?.state).toBe("LIVE");
    // a plain poll after the failure (no retry) does not start a new swap
    const again = rig();
    const s2 = steps(again);
    await prepare(s2, ctxOf());
    again.box.failProxyStop = true;
    const f = ctxOf();
    await expect(s2.cut.act(f.ctx, await obsOf(s2, f))).rejects.toMatchObject({ retryable: true });
    again.box.failProxyStop = false;
    const poll = ctxOf();
    await expect(s2.cut.act(poll.ctx, await obsOf(s2, poll))).rejects.toMatchObject({ retryable: true });
    expect(again.box.coolifyProxy.running).toBe(true);
  });
  it("a retry after the approval window still takes the ports when the approval stood as the first swap began; with no such swap it is refused", async () => {
    const { r, s } = await ready();
    r.box.failProxyStop = true;
    const first = ctxOf();
    await expect(s.cut.act(first.ctx, await obsOf(s, first))).rejects.toMatchObject({ retryable: true });
    r.box.failProxyStop = false;
    // hours later (the fix took longer than the 30 minute window): no swap on record, so the expired approval is refused
    const late = new Date("2026-11-26T14:00:00Z");
    const bare = ctxOf({ trigger: "retry", now: late });
    await expect(s.cut.act(bare.ctx, await obsOf(s, bare))).rejects.toMatchObject({ code: "cutover.approval-expired", retryable: false });
    // the first swap began inside the window: "Try again" is the go-ahead for the same plan
    const retry = ctxOf({ trigger: "retry", now: late, step: { compensation: { inPlaceSwapAt: "2026-11-26T10:00:00Z" } } });
    expect((await s.cut.act(retry.ctx, await obsOf(s, retry))).outcome).toBe("done");
    expect(r.box.tugraProxy).toEqual({ state: "running", published: true });
  });
  it("a domain that fails its check after the switch keeps polling, then fails retryably naming the host once the window is over", async () => {
    const { r, s } = await ready();
    // api shares data with Coolify's copy, so it is only checked after the switch: make it answer differently then
    r.box.differs.add("api.example.com");
    const c = ctxOf();
    expect(await s.cut.act(c.ctx, await obsOf(s, c))).toEqual({ outcome: "continue", pollAfterMs: 15_000 });
    expect(c.patches.map((p) => Object.keys(p)[0])).toEqual(["freezeStartedAt"]); // the window of downtime is not closed while a domain fails
    const late = ctxOf({ now: new Date("2026-11-26T10:10:00Z"), step: { compensation: { inPlaceSwapAt: "2026-11-26T10:00:00Z" } } });
    await expect(s.cut.act(late.ctx, await obsOf(s, late))).rejects.toMatchObject({ code: "cutover.inplace-host-not-verified", params: { hosts: ["api.example.com"] }, retryable: true });
    // the step never reverses by itself: the server is still Tugra's until the owner decides
    expect(r.box.tugraProxy.published).toBe(true);
  });
  it("a host that is still pending after the switch does not end the freeze, and is named by the host deadline: pending is not passed", async () => {
    const { r, s } = await ready();
    // the verify pass ran out of time for api (its check is pending, not failed) while every other domain passed and the certificates are done
    const pend = <T extends { status: string; items: Array<{ name: string; domains: Array<{ finalCheck: string }> }> }>(st: T): T => (st.status !== "SWAPPED" && st.status !== "VERIFIED" ? st : { ...st, status: "SWAPPED" as const, verified: false, items: st.items.map((i) => (i.name === "api" ? { ...i, domains: i.domains.map((d) => ({ ...d, finalCheck: "pending" as const })) } : i)) });
    const verify = r.svc.runVerify.bind(r.svc);
    const state = r.svc.runState.bind(r.svc);
    jest.spyOn(r.svc, "runVerify").mockImplementation(async (...a: Parameters<typeof verify>) => pend(await verify(...a)) as never);
    jest.spyOn(r.svc, "runState").mockImplementation(async (...a: Parameters<typeof state>) => {
      const st = await state(...a);
      return st ? (pend(st) as never) : null;
    });
    const c = ctxOf();
    expect(await s.cut.act(c.ctx, await obsOf(s, c))).toEqual({ outcome: "continue", pollAfterMs: 15_000 });
    expect(c.patches.map((p) => Object.keys(p)[0])).toEqual(["freezeStartedAt"]); // the window of downtime is not closed while a host has not passed
    const late = ctxOf({ now: new Date("2026-11-26T10:10:00Z"), step: { compensation: { inPlaceSwapAt: "2026-11-26T10:00:00Z" } } });
    await expect(s.cut.act(late.ctx, await obsOf(s, late))).rejects.toMatchObject({ code: "cutover.inplace-host-not-verified", params: { hosts: ["api.example.com"] }, retryable: true });
  });
  it("a takeover swapped before routes were told apart, with two paths on one hostname, does not complete even though every domain reads as passed", async () => {
    const { r, s } = await ready();
    const amb = <T extends { items: Array<{ name: string; domains: Array<{ host: string; path?: string }> }> }>(st: T): T => ({
      ...st,
      items: st.items.map((i) => (i.name === "api" ? { ...i, domains: i.domains.map((d) => ({ ...d, host: "web.example.com" })) } : i.name === "web" ? { ...i, domains: i.domains.map((d) => ({ ...d, path: "/shop" })) } : i)),
    });
    const verify = r.svc.runVerify.bind(r.svc);
    const state = r.svc.runState.bind(r.svc);
    jest.spyOn(r.svc, "runVerify").mockImplementation(async (...a: Parameters<typeof verify>) => amb(await verify(...a)) as never);
    jest.spyOn(r.svc, "runState").mockImplementation(async (...a: Parameters<typeof state>) => {
      const st = await state(...a);
      return st ? (amb(st) as never) : null;
    });
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-route-ambiguous", retryable: true });
  });
  it("a step whose ports were found lost does not complete, whatever its domains passed before", async () => {
    const { r, s } = await ready();
    // the first pass leaves the takeover SWAPPED with every domain passed; the timer then finds Coolify's proxy back on the ports (`swap_lost`)
    const real = r.svc.runVerify.bind(r.svc);
    jest.spyOn(r.svc, "runVerify").mockImplementationOnce(async (...a: Parameters<typeof real>) => ({ ...(await real(...a)), status: "SWAPPED" as const, failureCode: "swap_lost" as const, verified: true }));
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-swap-lost", retryable: true });
  });
  it("certificates that never come end in a retryable failure naming the domains once the attempts are used up", async () => {
    const { r, s } = await ready();
    r.box.leWorks = false;
    const c = ctxOf();
    let last: unknown;
    for (let i = 0; i < 4; i++) last = await s.cut.act(c.ctx, await obsOf(s, c)).catch((e) => e);
    expect(last).toBeInstanceOf(StepFailure);
    expect((last as StepFailure).code).toBe("cutover.inplace-certs-pending");
    expect((last as StepFailure).retryable).toBe(true);
    // Coolify's certificate was put back so the domain kept a valid one
    expect(r.box.fallback.has("web.example.com")).toBe(true);
  });
  it("reverse (and abort) give the server back with nothing lost: Coolify's containers and proxy run again and the swap record reads reversed", async () => {
    const { r, s } = await ready();
    const c = ctxOf();
    await s.cut.act(c.ctx, await obsOf(s, c));
    expect(await s.cut.compensate(c.ctx, "reverse")).toEqual({ outcome: "done" });
    expect(r.box.coolifyProxy.running).toBe(true);
    expect(r.box.tugraProxy.published).toBe(false);
    expect([...r.box.ctrs.values()].every((x) => x.running)).toBe(true);
    expect((await s.world.getSwap(RUN, "srv1"))?.state).toBe("REVERSED");
    expect(await s.cut.compensate(c.ctx, "abort")).toEqual({ outcome: "done" });
    expect(await s.cut.compensate(c.ctx, "cleanup")).toEqual({ outcome: "nothing-to-do" });
  });
  it("a give-back that cannot finish is a failed compensation (never a silent success)", async () => {
    const { r, s } = await ready();
    const c = ctxOf();
    await s.cut.act(c.ctx, await obsOf(s, c));
    r.box.status = "OFFLINE";
    const res = await s.cut.compensate(c.ctx, "reverse");
    expect(res.outcome).toBe("failed");
    expect(res.code).toBe("cutover.inplace-give-back-failed");
  });
  it("a swap that a crash left in the middle is reported, not guessed at", async () => {
    const { r, s } = await ready();
    const row = [...r.rows.values()][0];
    row.status = "SWAPPING";
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-swap-interrupted", retryable: false });
  });
});

describe("CUTOVER of an in-place run: an app with no domain", () => {
  const worker: BoxApp = { appId: "appwrk", itemRef: "app:s1:wrkuuid", name: "queue-worker", host: "", ctrId: H("e"), ctrName: "wrkuuid-20261125T101010", image: "wrkuuid:eee555" };
  const obsOf = async (s: ReturnType<typeof steps>, c: ReturnType<typeof ctxOf>) => ({ opId: "op1", servers: [{ serverId: "srv1", name: "edge-box", acmeEmailOk: true }], swap: (await s.world.getSwap(RUN, "srv1")) as never, inPlace: await s.cut.state(c.ctx) });

  it("is switched with the others and judged by its container: Coolify's copy stops first, Tugra's runs, the takeover ends VERIFIED", async () => {
    const r = rig({ apps: [web, worker] });
    const s = steps(r);
    await prepare(s, ctxOf());
    expect(r.box.tugraRunning.has("appwrk")).toBe(false); // never run beside Coolify's copy
    const c = ctxOf();
    expect((await s.cut.act(c.ctx, await obsOf(s, c))).outcome).toBe("done");
    expect(r.box.ctrs.get(worker.ctrId)!.running).toBe(false);
    expect(r.box.tugraRunning.has("appwrk")).toBe(true);
    expect((await s.cut.state(c.ctx))?.items.find((i) => i.itemRef === worker.itemRef)).toMatchObject({ ready: "ok" });
  });
  it("one that does not come up fails the step with its name, retryably, and the swap is put back", async () => {
    const r = rig({ apps: [web, worker] });
    const s = steps(r);
    await prepare(s, ctxOf());
    r.box.appExits.add("appwrk");
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-app-not-ready", params: { app: "queue-worker" }, retryable: true });
    expect(r.box.ctrs.get(worker.ctrId)!.running).toBe(true);
    expect(r.box.coolifyProxy.running).toBe(true);
    expect(r.box.tugraRunning.has("appwrk")).toBe(false);
  });
  it("a run that was planned before the app took part (it waits at VERIFY) is planned again at CUTOVER: the owner is told by name that the app is now included, nothing is switched, and Try again goes on", async () => {
    const r = rig({ apps: [web, worker] });
    const s = steps(r);
    await prepare(s, ctxOf());
    // the stored takeover as an older release made it: the app skipped for having no domain
    const old = [...r.rows.values()][0];
    Object.assign((old.items as Array<Record<string, unknown>>).find((i) => i.itemRef === worker.itemRef)!, { state: "skipped", issues: ["no_domain"], afterSwitch: undefined, ready: undefined, container: null });
    // VERIFY still shows it, honestly: it is part of what the cutover will do
    const review = s.dark.review(await s.dark.state(ctxOf().ctx));
    expect(review.suite.map((x) => x.code)).toContain("verify.inplace-app-worker");
    expect(review.suite.some((x) => x.code === "verify.inplace-app-left-out")).toBe(false);

    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-plan-changed", params: { apps: "-", hosts: "-", added: "queue-worker" }, retryable: true });
    expect(r.box.coolifyProxy.running).toBe(true); // nothing was switched
    expect(r.box.ctrs.get(worker.ctrId)!.running).toBe(true);
    expect(r.box.tugraRunning.size).toBe(0);
    expect((await s.cut.state(c.ctx))?.status).toBe("GIVEN_BACK");
    expect(old.status).toBe("GIVEN_BACK");
    expect(c.comp.inPlaceDriftRefused).toBe(true);

    // the owner reads it and presses Try again: the new plan has the app, and it goes through
    const retry = ctxOf({ trigger: "retry", step: { compensation: c.comp } });
    expect((await s.cut.act(retry.ctx, await obsOf(s, retry))).outcome).toBe("done");
    expect(r.box.tugraRunning.has("appwrk")).toBe(true);
    expect(r.box.ctrs.get(worker.ctrId)!.running).toBe(false);
    expect((await s.cut.state(retry.ctx))?.items.find((i) => i.itemRef === worker.itemRef)).toMatchObject({ ready: "ok" });
  });
  it("a takeover already planned with the app in it is not refused for it", async () => {
    const r = rig({ apps: [web, worker] });
    const s = steps(r);
    await prepare(s, ctxOf());
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).resolves.toMatchObject({ outcome: "done" });
  });
});

// ───────────────────────────── the login of a database in the run ─────────────────────────────

describe("a database keeps the login its data has, in the run", () => {
  const pg: BoxDb = { dbId: "db1", itemRef: "database:s1:pguuid", name: "main-db", engine: "POSTGRES", ctrId: H("d"), ctrName: "pguuid", image: "postgres:16-alpine", rows: 42 };
  const FRESH = { username: "tugra", password: "fresh-pw-canary", database: "slug" };
  const withDb = () => {
    const r = rig({ apps: [web] });
    r.box.addDb(pg);
    return { r, s: steps(r) };
  };
  const obsOf = async (s: ReturnType<typeof steps>, c: ReturnType<typeof ctxOf>) => ({ opId: "op1", servers: [{ serverId: "srv1", name: "edge-box", acmeEmailOk: true }], swap: (await s.world.getSwap(RUN, "srv1")) as never, inPlace: await s.cut.state(c.ctx) });

  it("Try again after a login that could not be read reads it again: once the owner fixed the cause, DEPLOY_DARK passes (it used to fail the same way forever)", async () => {
    const { r, s } = withDb();
    r.box.dbLoginUnreadable.add("db1");
    const c = ctxOf();
    await expect(prepare(s, c)).rejects.toMatchObject({ code: "deploy-dark.inplace-db-login", params: { database: "main-db", issue: "db_login_unreadable" }, retryable: true });
    r.box.dbLoginUnreadable.delete("db1");
    expect(await prepare(s, c)).toEqual({ outcome: "done" });
    expect((await s.dark.state(c.ctx))?.items.find((i) => i.itemRef === pg.itemRef)).toMatchObject({ login: { state: "same" } });
  });
  it("DEPLOY_DARK shows one line per database: the same login as Coolify, compared by hash, with no value anywhere", async () => {
    const { r, s } = withDb();
    r.box.dbRecord.set("db1", FRESH); // an older release made a fresh login: it is set to Coolify's before the test is read
    const c = ctxOf();
    expect(await prepare(s, c)).toEqual({ outcome: "done" });
    const state = (await s.dark.state(c.ctx))!;
    const gate = s.dark.postGate(state);
    expect(gate.checks.filter((x) => x.id === "deploy-dark.inplace-db-login").map((x) => [x.code, x.status, x.subject])).toEqual([["deploy-dark.inplace-db-login-same", "pass", pg.itemRef]]);
    expect(s.dark.review(state).suite.map((x) => [x.code, x.status])).toContainEqual(["verify.inplace-db-login-same", "pass"]);
    expect(JSON.stringify([state, gate, s.dark.review(state)])).not.toMatch(/fresh-pw-canary|pw-db1/);
    expect(r.box.dbRecord.get("db1")).toMatchObject({ username: "app", database: "appdb" });
  });

  it("a login Coolify's container does not give stops DEPLOY_DARK retryably, naming the database, before anything of Coolify's is touched", async () => {
    const { r, s } = withDb();
    r.box.dbLoginUnreadable.add("db1");
    await expect(prepare(s, ctxOf())).rejects.toMatchObject({ code: "deploy-dark.inplace-db-login", params: { database: "main-db", issue: "db_login_unreadable" }, retryable: true });
    expect(r.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
    expect(r.box.tugraProxy.published).toBe(false);
  });

  it("a record that changed since the test is set to Coolify's login again by the swap before it stops anything; one that cannot be is refused by name, retryably", async () => {
    const { r, s } = withDb();
    await prepare(s, ctxOf());
    r.box.dbRecord.set("db1", FRESH); // the record changed after the test
    r.box.failAlign.add("db1");
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-db-login", params: { database: "main-db" }, retryable: true });
    expect(r.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
    expect(r.box.coolifyProxy.running).toBe(true);
    r.box.failAlign.delete("db1");
    const again = ctxOf();
    expect((await s.cut.act(again.ctx, await obsOf(s, again))).outcome).toBe("done");
    expect(r.box.dbRecord.get("db1")).toEqual({ username: "app", password: "pw-db1", database: "appdb" });
    expect(r.box.tugraProxy.published).toBe(true);
  });

  it("the live case: the first CUTOVER failed on the login and was put back, 'Try again' repairs the record before it stops anything and succeeds", async () => {
    const { r, s } = withDb();
    r.box.dbRecord.set("db1", FRESH);
    r.box.dbLoginRefused.add("db1"); // what the engine said with the fresh login on Coolify's data
    // the test of the run found the record already aligned by the release; model the failed first attempt by a refusal after the start
    await prepare(s, ctxOf());
    const first = ctxOf();
    await expect(s.cut.act(first.ctx, await obsOf(s, first))).rejects.toMatchObject({ code: "cutover.inplace-database-login-failed", params: { database: "main-db", reason: "login_failed" }, retryable: true });
    expect([...r.box.ctrs.values()].every((x) => x.running)).toBe(true); // put back cleanly
    r.box.dbLoginRefused.delete("db1"); // with Coolify's own login the engine accepts it
    const retry = ctxOf({ trigger: "retry" });
    expect((await s.cut.act(retry.ctx, await obsOf(s, retry))).outcome).toBe("done");
    expect(r.box.dbRecord.get("db1")).toMatchObject({ username: "app" });
    const events = r.box.events;
    expect(events.lastIndexOf("tugra-db:start:db1")).toBeGreaterThan(events.indexOf("align:db1"));
  });

  it("an engine that never opens and rows that differ are their own failures, each naming the database", async () => {
    const a = withDb();
    a.r.box.dbNotReady.add("db1");
    await prepare(a.s, ctxOf());
    const ca = ctxOf();
    await expect(a.s.cut.act(ca.ctx, await obsOf(a.s, ca))).rejects.toMatchObject({ code: "cutover.inplace-database-not-ready", params: { database: "main-db", reason: "not_ready" } });
    const b = withDb();
    b.r.box.dbDiffers.add("db1");
    await prepare(b.s, ctxOf());
    const cb = ctxOf();
    await expect(b.s.cut.act(cb.ctx, await obsOf(b.s, cb))).rejects.toMatchObject({ code: "cutover.inplace-database-rows-differ", params: { database: "main-db", reason: "differs" } });
  });

  it("refusalOf names the database of a refused login", () => {
    const e = new ConflictException({ statusCode: 409, message: "takeover_db_login", code: "takeover_db_login", database: "main-db" });
    expect(refusalOf("cutover", e)).toEqual({ code: "cutover.inplace-db-login", params: { database: "main-db" }, retryable: true });
    expect(refusalOf("deploy-dark", e)?.code).toBe("deploy-dark.inplace-db-login");
  });
});

// ───────────────────────────── a database runs exactly what Coolify's ran, in the run ─────────────────────────────

describe("a database runs exactly what Coolify's container ran, in the run", () => {
  const redis: BoxDb = { dbId: "db1", itemRef: "database:s1:rduuid", name: "cache-db", engine: "REDIS", ctrId: H("d"), ctrName: "rduuid", image: "redis:7.2-alpine", dataMount: "/data", rows: 95_000 };
  const withRedis = () => {
    const r = rig({ apps: [web] });
    r.box.addDb(redis);
    return { r, s: steps(r) };
  };
  const obsOf = async (s: ReturnType<typeof steps>, c: ReturnType<typeof ctxOf>) => ({ opId: "op1", servers: [{ serverId: "srv1", name: "edge-box", acmeEmailOk: true }], swap: (await s.world.getSwap(RUN, "srv1")) as never, inPlace: await s.cut.state(c.ctx) });

  it("DEPLOY_DARK and VERIFY show one line per database: runs exactly like Coolify's (command, settings, login), with no value anywhere", async () => {
    const { r, s } = withRedis();
    const c = ctxOf();
    expect(await prepare(s, c)).toEqual({ outcome: "done" });
    const state = (await s.dark.state(c.ctx))!;
    const gate = s.dark.postGate(state);
    expect(gate.checks.filter((x) => x.id === "deploy-dark.inplace-db-spec").map((x) => [x.code, x.status, x.subject])).toEqual([["deploy-dark.inplace-db-spec-same", "pass", redis.itemRef]]);
    expect(s.dark.review(state).suite.map((x) => [x.code, x.status])).toContainEqual(["verify.inplace-db-spec-same", "pass"]);
    expect(JSON.stringify([state, gate, s.dark.review(state)])).not.toMatch(/pw-db1|requirepass/);
    expect(r.box.runSpecs.get("db1")!.exec?.cmd).toContain("--appendonly");
  });

  it("a command that cannot be read or carried stops DEPLOY_DARK retryably, naming the database and the options that differ (never a value), before anything of Coolify's is touched", async () => {
    const a = withRedis();
    a.r.box.specUnreadable.add("db1");
    await expect(prepare(a.s, ctxOf())).rejects.toMatchObject({ code: "deploy-dark.inplace-db-spec", params: { database: "cache-db", issue: "db_spec_unreadable", flags: "-" }, retryable: true });
    const b = withRedis();
    b.r.box.specDiffers.set("db1", ["--appendonly"]);
    await expect(prepare(b.s, ctxOf())).rejects.toMatchObject({ code: "deploy-dark.inplace-db-spec", params: { database: "cache-db", issue: "db_spec_unaligned", flags: "--appendonly" }, retryable: true });
    expect(b.r.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
    expect(b.s.dark.review((await b.s.dark.state(ctxOf().ctx))!).suite.map((x) => [x.code, x.status])).toContainEqual(["verify.inplace-db-spec-differs", "fail"]);
  });

  it("the live case: CUTOVER put the swap back (Redis without its append-only file), 'Try again' on the release that records Coolify's command passes with nothing else", async () => {
    const { r, s } = withRedis();
    // the release before: the record carries no run spec, so Tugra's container runs its own command
    const own = r.box.alignDatabaseRunSpec;
    r.box.alignDatabaseRunSpec = undefined as never;
    await prepare(s, ctxOf());
    const first = ctxOf();
    await expect(s.cut.act(first.ctx, await obsOf(s, first))).rejects.toMatchObject({ code: "cutover.inplace-database-persistence-differs", params: { database: "cache-db", reason: "persistence_differs" }, retryable: true });
    expect([...r.box.ctrs.values()].every((x) => x.running)).toBe(true); // put back cleanly, Coolify's Redis untouched
    r.box.alignDatabaseRunSpec = own;
    const retry = ctxOf({ trigger: "retry" });
    expect((await s.cut.act(retry.ctx, await obsOf(s, retry))).outcome).toBe("done");
    expect(r.box.runSpecs.get("db1")!.exec?.cmd).toContain("--appendonly");
    expect(r.box.events.lastIndexOf("tugra-db:start:db1")).toBeGreaterThan(r.box.events.indexOf("spec:db1"));
  });

  it("refusalOf names Coolify's proxy files that keep the switch from starting, and says when they could not be read", () => {
    const e = new ConflictException({ statusCode: 409, message: "takeover_proxy_routes", code: "takeover_proxy_routes", files: "nas.yaml (nas.example.com)" });
    expect(refusalOf("cutover", e)).toEqual({ code: "cutover.inplace-proxy-routes", params: { files: "nas.yaml (nas.example.com)" }, retryable: true });
    const u = new ConflictException({ statusCode: 409, message: "takeover_proxy_routes", code: "takeover_proxy_routes", unread: true });
    expect(refusalOf("deploy-dark", u)).toEqual({ code: "deploy-dark.inplace-proxy-unread", params: {}, retryable: true });
  });
  it("refusalOf names the database and the option names of a refused command", () => {
    const e = new ConflictException({ statusCode: 409, message: "takeover_db_spec", code: "takeover_db_spec", database: "cache-db", flags: "--appendonly" });
    expect(refusalOf("cutover", e)).toEqual({ code: "cutover.inplace-db-spec", params: { database: "cache-db", flags: "--appendonly" }, retryable: true });
    expect(refusalOf("deploy-dark", e)?.code).toBe("deploy-dark.inplace-db-spec");
  });

  it("refusalOf turns a switch refused because Coolify redeployed an app into a retry that tests again, naming the app", () => {
    const e = new ConflictException({ statusCode: 409, message: "takeover_source_changed", code: "takeover_source_changed", app: "api" });
    expect(refusalOf("cutover", e)).toEqual({ code: "cutover.inplace-source-changed", params: { app: "api" }, retryable: true });
    const rt = new ConflictException({ statusCode: 409, message: "takeover_app_runtime", code: "takeover_app_runtime", app: "api", flags: "env:HOST" });
    expect(refusalOf("cutover", rt)).toEqual({ code: "cutover.inplace-app-runtime", params: { app: "api", flags: "env:HOST" }, retryable: true });
    const px = new ConflictException({ statusCode: 409, message: "takeover_proxy_changed", code: "takeover_proxy_changed" });
    expect(refusalOf("cutover", px)).toEqual({ code: "cutover.inplace-proxy-changed", params: {}, retryable: true });
  });
  it("refusalOf names the service and the credential variables of a switch refused because Coolify's containers run other keys than the record can take", () => {
    const e = new ConflictException({ statusCode: 409, message: "takeover_service_env", code: "takeover_service_env", service: "search", flags: "env:MEILI_MASTER_KEY" });
    expect(refusalOf("cutover", e)).toEqual({ code: "cutover.inplace-service-env", params: { service: "search", flags: "env:MEILI_MASTER_KEY" }, retryable: true });
    expect(INPLACE_RUN_CODES).toContain("cutover.inplace-service-env");
  });
});

describe("codes", () => {
  it("every takeover failure has a cutover code and every code the in-place steps use is declared", () => {
    for (const f of TAKEOVER_FAILURE_CODES) expect(INPLACE_RUN_CODES).toContain(CUTOVER_FAILURE[f]);
    expect(new Set(INPLACE_RUN_CODES).size).toBe(INPLACE_RUN_CODES.length);
  });
  it("refusalOf gives each reason of a failed carry its own code and names the apps", () => {
    const e = (reason: string) => new ConflictException({ statusCode: 409, message: "takeover_carry", code: "takeover_carry", reason, apps: "shop-web" });
    for (const reason of ["session", "consent", "source", "failed", "closed"]) {
      expect(refusalOf("cutover", e(reason))).toEqual({ code: `cutover.inplace-carry-${reason}`, params: { apps: "shop-web" }, retryable: true });
      expect(refusalOf("deploy-dark", e(reason))?.code).toBe(`deploy-dark.inplace-carry-${reason}`);
    }
    expect(refusalOf("cutover", e("blocked"))?.code).toBe("cutover.inplace-carry-gate");
    // apps tested before their settings were carried must be started again: trying the same swap again would not change that
    expect(refusalOf("cutover", e("stale"))).toMatchObject({ code: "cutover.inplace-carry-stale", retryable: false });
  });
  it("refusalOf maps HTTP refusals and leaves every other error to the caller", () => {
    expect(refusalOf("cutover", new ForbiddenException("x"))?.code).toBe("cutover.inplace-owner-only");
    expect(refusalOf("cutover", new ConflictException("takeover_server_busy"))).toMatchObject({ code: "cutover.inplace-server-busy", retryable: true });
    expect(refusalOf("cutover", new RunLeaseLostError("r"))).toBeNull();
    expect(refusalOf("cutover", new Error("boom"))).toBeNull();
  });
});

// ───────────────────────────── a campaign's in-place wave with a compose service ─────────────────────────────

const blog: BoxService = {
  appId: "appsvc",
  itemRef: "service:s1:svcuuid",
  name: "blog",
  hosts: ["blog.example.com"],
  project: "tugra_appsvc",
  compose: [
    { service: "ghost", image: "ghost:5", dependsOn: ["db"], named: [{ source: "content", target: "/var/lib/ghost/content" }] },
    { service: "db", image: "postgres:16", named: [{ source: "pgdata", target: "/var/lib/postgresql/data" }] },
  ],
  composeVolumes: [
    { key: "content", dockerName: "tugra_appsvc_content", external: false },
    { key: "pgdata", dockerName: "tugra_appsvc_pgdata", external: false },
  ],
  members: [
    { service: "ghost", ctrId: H("5"), ctrName: "ghost-svcuuid", image: "ghost:5", mounts: [{ type: "volume", source: "svcuuid_content", dest: "/var/lib/ghost/content", rw: true }], networks: [{ name: "svcuuid", aliases: ["ghost"] }] },
    { service: "db", ctrId: H("6"), ctrName: "db-svcuuid", image: "postgres:16", mounts: [{ type: "volume", source: "svcuuid_pgdata", dest: "/var/lib/postgresql/data", rw: true }], networks: [{ name: "svcuuid", aliases: ["db"] }] },
  ],
};

describe("an in-place wave of a campaign takes a compose service over with the apps", () => {
  async function ready() {
    const r = rig({ apps: [web], services: [blog] });
    const s = steps(r);
    await prepare(s, ctxOf());
    return { r, s };
  }
  const obsOf = async (s: ReturnType<typeof steps>, c: ReturnType<typeof ctxOf>) => ({ opId: "op1", servers: [{ serverId: "srv1", name: "edge-box", acmeEmailOk: true }], swap: (await s.world.getSwap(RUN, "srv1")) as never, inPlace: await s.cut.state(c.ctx) });

  it("DEPLOY_DARK plans the service with the app in the run's takeover and tests the app that can run alongside", async () => {
    const { r, s } = await ready();
    const row = [...r.rows.values()][0];
    expect(row.runId).toBe(RUN);
    expect((row.items as Array<{ itemRef: string; kind?: string; state: string }>).map((i) => [i.itemRef, i.kind ?? "app", i.state])).toEqual([
      ["app:s1:webuuid", "app", "prepared"],
      ["service:s1:svcuuid", "service", "prepared"],
    ]);
    // the service shares data with Coolify's containers: not started next to them
    expect(r.box.tugraSvcRunning.size).toBe(0);
    expect(s.dark.postGate(await s.dark.state(ctxOf().ctx)).passed).toBe(true);
  });
  it("VERIFY shows the service as a switched-together warning, naming how many containers it has", async () => {
    const { s } = await ready();
    const review = s.dark.review(await s.dark.state(ctxOf().ctx));
    expect(review.suite.map((x) => [x.code, x.status, x.params?.members ?? null])).toEqual([
      ["verify.inplace-box-warning", "warn", null],
      ["verify.inplace-app-runtime-same", "pass", null],
      ["verify.inplace-domain-checked", "pass", null],
      // its containers are compared once they run at the switch: until then the review says what is not carried
      ["verify.inplace-service-runtime", "warn", null],
      ["verify.inplace-service", "warn", 2],
    ]);
    expect(review.suite[0].params).toMatchObject({ why: "tested_alongside" });
    expect(review.hosts).toEqual(["blog.example.com", "web.example.com"]);
  });
  it("a service left out of the takeover that has a domain must be accepted by name", () => {
    const suite = inPlaceSuite({
      id: "tk1",
      status: "TESTING",
      failureCode: null,
      items: [{ itemRef: "service:s1:x", name: "blog", kind: "service", buildMode: "reuse-image", skipped: true, issues: ["service_member_unmapped"], domains: [{ host: "blog.example.com", tempCheck: "pending", finalCheck: "pending", cert: "pending" }] }],
      gate: { ok: true },
      pending: 0,
      certWorkLeft: false,
      verified: false,
      proxy: {} as never,
      bindBefore: "public",
    });
    expect(suite.map((x) => [x.code, x.status, x.ackable ?? false])).toEqual([["verify.inplace-app-left-out", "fail", true]]);
  });
  it("an app left out because it would not run exactly like Coolify's container is named with what differs, and may be accepted by name", () => {
    const base = { id: "tk1", status: "TESTING" as const, failureCode: null, gate: { ok: true as const }, pending: 0, certWorkLeft: false, verified: false, proxy: {} as never, bindBefore: "public" as const };
    const suite = inPlaceSuite({ ...base, items: [{ itemRef: "app:s1:api", name: "api", buildMode: "reuse-image", skipped: true, issues: ["app_runtime_differs"], spec: { state: "differs", flags: ["env:PORT", "ulimit:nofile"] }, domains: [{ host: "api.example.com", tempCheck: "pending", finalCheck: "pending", cert: "pending" }] }] });
    expect(suite.map((x) => [x.code, x.status, x.ackable ?? false, x.params?.flags])).toEqual([["verify.inplace-app-runtime-differs", "fail", true, "env:PORT, ulimit:nofile"]]);
    // a switch put back because an app's copy ran differently names the app and what differed
    expect(dbFailureParams({ items: [{ itemRef: "app:s1:api", name: "api", buildMode: "reuse-image", exclusive: true, spec: { state: "differs", flags: ["init"] }, domains: [] }] })).toEqual({ app: "api", flags: "init" });
  });
  it("an app left out for a variable that names another project's resource is named and can never be accepted; the switch refuses it by name", () => {
    const base = { id: "tk1", status: "TESTING" as const, failureCode: null, gate: { ok: true as const }, pending: 0, certWorkLeft: false, verified: false, proxy: {} as never, bindBefore: "public" as const };
    const suite = inPlaceSuite({ ...base, items: [{ itemRef: "app:s1:api", name: "api", buildMode: "reuse-image", skipped: true, issues: ["env_foreign_host"], spec: { state: "differs", flags: ["env:DATABASE_URL", "env:REDIS_URL"] }, domains: [{ host: "api.example.com", tempCheck: "pending", finalCheck: "pending", cert: "pending" }] }] });
    expect(suite.map((x) => [x.code, x.status, x.ackable ?? false, x.params?.flags])).toEqual([["verify.inplace-env-foreign-host", "fail", false, "env:DATABASE_URL, env:REDIS_URL"]]);
    const e = new ConflictException({ statusCode: 409, message: "takeover_env_foreign_host", code: "takeover_env_foreign_host", app: "api", flags: "env:DATABASE_URL" });
    expect(refusalOf("cutover", e)).toEqual({ code: "cutover.inplace-env-foreign-host", params: { app: "api", flags: "env:DATABASE_URL" }, retryable: true });
  });
  it("CUTOVER switches the service together with the proxies and ends VERIFIED once every domain has its new certificate", async () => {
    const { r, s } = await ready();
    const c = ctxOf();
    const res = await s.cut.act(c.ctx, await obsOf(s, c));
    expect(res.outcome).toBe("done");
    expect(r.box.tugraSvcRunning.has("appsvc")).toBe(true);
    expect([H("5"), H("6")].map((id) => r.box.ctrs.get(id)!.running)).toEqual([false, false]);
    expect(r.box.leIssued).toEqual(new Set(["web.example.com", "blog.example.com"]));
    expect(s.cut.postGate(await obsOf(s, c)).passed).toBe(true);
  });
  it("a service that does not come up ready fails the step with its own code and puts everything back", async () => {
    const { r, s } = await ready();
    r.box.svcUnhealthy.add("appsvc:ghost");
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-service-not-ready", retryable: true });
    expect(r.box.coolifyProxy.running).toBe(true);
    expect(r.box.tugraSvcRunning.size).toBe(0);
    expect([H("5"), H("6")].map((id) => r.box.ctrs.get(id)!.running)).toEqual([true, true]);
    expect((await s.world.getSwap(RUN, "srv1"))?.state).toBe("REVERSED");
  });
  it("a database inside the service that looks different fails with its own code and everything is put back", async () => {
    const { r, s } = await ready();
    r.box.dbDiffers.add("appsvc:db");
    const c = ctxOf();
    await expect(s.cut.act(c.ctx, await obsOf(s, c))).rejects.toMatchObject({ code: "cutover.inplace-service-verify-failed" });
    expect(r.box.ctrs.get(H("6"))!.running).toBe(true);
  });
  it("reverse gives every container of the service back to Coolify", async () => {
    const { r, s } = await ready();
    const c = ctxOf();
    await s.cut.act(c.ctx, await obsOf(s, c));
    expect(await s.cut.compensate(c.ctx, "reverse")).toEqual({ outcome: "done" });
    expect(r.box.tugraSvcRunning.size).toBe(0);
    expect([...r.box.ctrs.values()].every((x) => x.running)).toBe(true);
    expect(r.box.coolifyProxy.running).toBe(true);
  });
});
