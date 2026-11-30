import { Logger } from "@nestjs/common";
import { ACTOR, RunWorld, defaultPlan, H32 } from "./testing/run-world";
import type { ImportPlanResponse } from "../../importer/importer.service";
import type { ResolvedMapping } from "../../importer/import-mapping";
import { bindingOf, driftEmpty, rebasedExclusions, scopeDrift } from "./scope-binding";
import { resolveScope } from "./run-scope";

jest.setTimeout(30_000);

beforeAll(() => {
  jest.spyOn(Logger.prototype, "warn").mockImplementation();
  jest.spyOn(Logger.prototype, "error").mockImplementation();
  jest.spyOn(Logger.prototype, "log").mockImplementation();
});

const NEW_HASH = "e".repeat(32);
type Item = ImportPlanResponse["items"][number];
const app = (srv: string, ref: string, over: Partial<Item> = {}): Item => ({ itemRef: `app:${srv}:${ref}`, kind: "app", name: ref, proposed: { domain: `${ref}.example.com` }, risks: [], dependsOn: [], ...over });
const fleet = (items: Item[], planHash = H32): ImportPlanResponse => defaultPlan({ items, planHash, preflight: { databases: [], services: [], appsWithVolumeData: 0, hosts: [{ ref: "srvA" }, { ref: "srvB" }] } as never });
const BASE = [app("srvA", "shop"), app("srvA", "blog"), app("srvB", "api")];

describe("scope binding (pure)", () => {
  const binding = () => {
    const plan = fleet(BASE);
    const r = resolveScope(plan, { sourceServers: ["srvA"] });
    if ("fail" in r) throw new Error("scope");
    return bindingOf(plan, { sourceServers: ["srvA"] }, r.inScope);
  };

  it("a change on another server is no change of this run", () => {
    const live = fleet([...BASE.slice(0, 2), app("srvB", "api", { proposed: { domain: "api2.example.com" } }), app("srvB", "worker")], NEW_HASH);
    expect(driftEmpty(scopeDrift(binding(), live).drift)).toBe(true);
  });

  it("the consent for secret values running out (a renewed session) is no change of the item", () => {
    const live = fleet([app("srvA", "shop", { risks: [{ level: "blocker", code: "app.env.consentRequired", message: "x" }] }), app("srvA", "blog", { risks: [{ level: "blocker", code: "app.basicAuth.unreadable", message: "x" }] }), BASE[2]], NEW_HASH);
    expect(driftEmpty(scopeDrift(binding(), live).drift)).toBe(true);
  });

  describe("a compose item the consent decides whether it can be read", () => {
    const svc = (over: Partial<Item> = {}): Item => ({ itemRef: "service:srvA:search", kind: "service", name: "search", proposed: { members: ["search"] }, risks: [{ level: "warn", code: "service.compose.volume", message: "x" }], dependsOn: [], ...over });
    const unread = (): Item => svc({ proposed: null as never, risks: [{ level: "blocker", code: "service.compose.unavailable", message: "x" }] });
    const bindingOfScope = (items: Item[]) => {
      const plan = fleet(items);
      const r = resolveScope(plan, { sourceServers: ["srvA"] });
      if ("fail" in r) throw new Error("scope");
      return bindingOf(plan, { sourceServers: ["srvA"] }, r.inScope);
    };

    it("frozen with the consent, live without it (a renewed session): no change", () => {
      expect(driftEmpty(scopeDrift(bindingOfScope([svc(), ...BASE]), fleet([unread(), ...BASE], NEW_HASH)).drift)).toBe(true);
    });

    it("frozen without the consent, live with it (a grant after the freeze): no change", () => {
      expect(driftEmpty(scopeDrift(bindingOfScope([unread(), ...BASE]), fleet([svc(), ...BASE], NEW_HASH)).drift)).toBe(true);
    });

    it("an app without a compose file reads the same way", () => {
      const noFile = app("srvA", "stack", { risks: [{ level: "blocker", code: "app.compose.missing", message: "x" }], proposed: null as never });
      const withFile = app("srvA", "stack", { proposed: { domain: "stack.example.com", compose: "x" } as never });
      expect(driftEmpty(scopeDrift(bindingOfScope([withFile, ...BASE]), fleet([noFile, ...BASE], NEW_HASH)).drift)).toBe(true);
      expect(driftEmpty(scopeDrift(bindingOfScope([noFile, ...BASE]), fleet([withFile, ...BASE], NEW_HASH)).drift)).toBe(true);
    });

    it("a real change of a readable service, a new one and a removed one still show", () => {
      const changed = svc({ proposed: { members: ["search", "worker"] } });
      expect(scopeDrift(bindingOfScope([svc(), ...BASE]), fleet([changed, ...BASE], NEW_HASH)).drift.changed).toEqual(["search"]);
      expect(scopeDrift(bindingOfScope([unread(), ...BASE]), fleet(BASE, NEW_HASH)).drift.removed).toEqual(["search"]);
      expect(scopeDrift(bindingOfScope(BASE), fleet([unread(), ...BASE], NEW_HASH)).drift.added).toEqual(["search"]);
    });
  });

  it("names what changed on this server: a changed, a new and a removed app", () => {
    const live = fleet([app("srvA", "shop", { proposed: { domain: "new.example.com" } }), app("srvA", "cron"), BASE[2]], NEW_HASH);
    expect(scopeDrift(binding(), live).drift).toEqual({ added: ["cron"], removed: ["blog"], changed: ["shop"] });
  });

  it("re-based exclusions leave a new app elsewhere out and drop the row of an app that is gone", () => {
    const live = fleet([...BASE.slice(0, 2), app("srvB", "worker")], NEW_HASH);
    const r = resolveScope(live, { sourceServers: ["srvA"] });
    if ("fail" in r) throw new Error("scope");
    const old = { version: 1 as const, items: { "app:srvB:api": { include: false } }, projects: {}, gitSources: {}, acks: ["project.merge_existing:shop"] };
    const out = rebasedExclusions(live, r.inScope, { mapping: old });
    expect(out.mapping.items).toEqual({ "app:srvB:worker": { include: false } });
    expect(out.mapping.acks).toEqual(["project.merge_existing:shop"]);
  });
});

describe("a scoped run follows a fleet that changed elsewhere", () => {
  const resolved = (): ResolvedMapping => ({ version: 1, effective: [], projects: [], gitSources: [], conflicts: [], orphans: [], mappingHash: "f".repeat(32), counts: { renamed: 0, moved: 0, excluded: 0, aliased: 0, newProjects: 0, newEnvironments: 0 } }) as ResolvedMapping;
  const world = () => {
    const w = new RunWorld();
    w.port.plan_ = fleet(BASE);
    w.port.mappingFor = () => resolved();
    return w;
  };

  it("a new app on another server re-binds the run to the live plan: PREFLIGHT passes and the new app stays left out", async () => {
    const w = world();
    const id = await w.create({ scope: { sourceServers: ["srvA"] } });
    w.port.plan_ = fleet([...BASE, app("srvB", "worker")], NEW_HASH);
    await w.start(id);
    await w.settle(id);
    await w.settle(id);
    const pre = (await w.view(id)).steps.find((s) => s.key === "PREFLIGHT")!;
    expect(pre.status).toBe("PASSED");
    expect(pre.gate!.checks.find((c) => c.id === "preflight.plan-fresh")?.code).toBe("preflight.plan-rebound");
    const row = w.store.row(id);
    expect(row.planHash).toBe(NEW_HASH);
    expect((row.applyInput as { mapping: { items: Record<string, unknown> } }).mapping.items["app:srvB:worker"]).toEqual({ include: false });
    expect(w.store.codes(id)).toContain("preflight.plan-rebound");
    expect((row.applyInput as { planHash: string }).planHash).toBe(NEW_HASH);
  });

  it("a plan that reads differently at the apply (the owner allowed secret values after PREFLIGHT) is bound again and applied", async () => {
    const w = world();
    const id = await w.create({ scope: { sourceServers: ["srvA"] } });
    // PREFLIGHT reads through a renewed session without consent yet: another hash, the same own items
    w.port.plan_ = fleet(BASE, NEW_HASH);
    // at the apply the consent stands again: the source reads as it did when the run was made
    const asMade = fleet(BASE);
    Object.assign(w.port, { freshPlan: async () => ((w.port.plan_ = asMade), asMade) });
    await w.start(id);
    for (let i = 0; i < 6; i++) await w.settle(id);
    expect(w.store.codes(id)).toContain("preflight.plan-rebound");
    expect(w.store.row(id).failureCode ?? null).toBeNull();
    expect(w.port.calls).toContain("apply");
    expect(w.store.row(id).planHash).toBe(asMade.planHash);
    expect((w.store.row(id).applyInput as { planHash: string }).planHash).toBe(asMade.planHash);
    expect(w.store.codes(id)).toContain("import.plan-rebound");
  });

  it("a change of this server's own items found at the apply creates nothing", async () => {
    const w = world();
    const id = await w.create({ scope: { sourceServers: ["srvA"] } });
    const changed = fleet([app("srvA", "shop", { proposed: { domain: "new.example.com" } }), ...BASE.slice(1)], NEW_HASH);
    Object.assign(w.port, { freshPlan: async () => ((w.port.plan_ = changed), changed) });
    await w.start(id);
    for (let i = 0; i < 6; i++) await w.settle(id);
    expect(w.port.calls).not.toContain("apply");
    expect(w.store.row(id).failureCode).toBe("import.plan-changed");
  });

  it("after a re-bind the import applies with the re-bound hash, so it is not refused as a changed plan", async () => {
    const w = world();
    const id = await w.create({ scope: { sourceServers: ["srvA"] } });
    w.port.plan_ = fleet([...BASE, app("srvB", "worker")], NEW_HASH);
    await w.start(id);
    for (let i = 0; i < 6; i++) await w.settle(id);
    expect(w.store.row(id).failureCode ?? null).not.toBe("import.plan-changed");
    expect(w.port.calls).toContain("apply");
  });

  it("a change of this server's own app waits for the owner, who accepts the new plan by typing the server name", async () => {
    const w = world();
    const id = await w.create({ scope: { sourceServers: ["srvA"] } });
    w.port.plan_ = fleet([app("srvA", "shop", { proposed: { domain: "new.example.com" } }), ...BASE.slice(1)], NEW_HASH);
    await w.start(id);
    await w.settle(id);
    expect(w.stepStatus(id, "PREFLIGHT")).toBe("WAITING_APPROVAL");
    const check = (await w.view(id)).steps.find((s) => s.key === "PREFLIGHT")!.gate!.checks.find((c) => c.id === "preflight.scope-changed")!;
    expect(check).toMatchObject({ code: "preflight.scope-changed", ackable: true, params: { changed: 1, added: 0, removed: 0, items: ["shop"] } });
    expect(w.store.row(id).planHash).toBe(H32);
    const b = (await w.view(id)).nextAction.approval!;
    expect(b.confirm).toBe("target-server");
    await expect(w.service.approve(ACTOR, id, "PREFLIGHT", { boundHash: b.inputHash, acks: b.requiredAcks })).rejects.toThrow(/bad-confirmation/);
    await w.service.approve(ACTOR, id, "PREFLIGHT", { boundHash: b.inputHash, acks: b.requiredAcks, confirmName: "tugra-box" });
    await w.settle(id, "approve");
    expect(w.store.row(id).planHash).toBe(NEW_HASH);
    expect(w.store.codes(id)).toContain("preflight.plan-accepted");
    expect(w.stepStatus(id, "PREFLIGHT")).toBe("PASSED");
  });

  it("a whole-fleet run (no scope) still stops on any change", async () => {
    const w = world();
    const id = await w.create();
    w.port.plan_ = fleet([...BASE, app("srvB", "worker")], NEW_HASH);
    await w.start(id);
    await w.settle(id);
    const g = (await w.view(id)).steps.find((s) => s.key === "PREFLIGHT")!.gate!;
    expect(g.checks.find((c) => c.code === "preflight.plan-changed")).toBeDefined();
  });

  it("a reconnect after the session ran out binds when only other servers or the consent changed, and refuses a real change of this server", async () => {
    const w = world();
    const s = w.env.sessions.get("s1")!;
    s.baseUrl = "agent://srv-agent";
    const id = await w.create({ scope: { sourceServers: ["srvA"] } });
    s.state = "expired";
    w.port.plan_ = fleet([app("srvA", "shop", { risks: [{ level: "blocker", code: "app.env.consentRequired", message: "x" }] }), BASE[1], app("srvB", "api", { proposed: { domain: "x.example.com" } })], NEW_HASH);
    const r = await w.service.sourceSession(ACTOR, id, { agent: true });
    expect(w.store.row(id).sessionId).toBe(r.sessionId);

    // past PREFLIGHT, a real change of this server is refused (the import was bound to the old plan)
    const w2 = world();
    w2.env.sessions.get("s1")!.baseUrl = "agent://srv-agent";
    const id2 = await w2.create({ scope: { sourceServers: ["srvA"] } });
    w2.store.stepRows.get(id2)!.find((x) => x.key === "PREFLIGHT")!.status = "PASSED";
    w2.port.plan_ = fleet([BASE[0], BASE[2]], NEW_HASH);
    await expect(w2.service.sourceSession(ACTOR, id2, { agent: true })).rejects.toThrow(/plan-changed/);
  });

  it("a reconnect before PREFLIGHT passed binds a run whose own items changed; PREFLIGHT names the change and takes the acceptance", async () => {
    const w = world();
    const s = w.env.sessions.get("s1")!;
    s.baseUrl = "agent://srv-agent";
    const id = await w.create({ scope: { sourceServers: ["srvA"] } });
    s.state = "expired";
    w.port.session = "expired";
    await w.start(id);
    await w.settle(id);
    expect(w.stepStatus(id, "PREFLIGHT")).not.toBe("PASSED");
    w.port.plan_ = fleet([app("srvA", "shop", { proposed: { domain: "new.example.com" } }), ...BASE.slice(1)], NEW_HASH);
    const r = await w.service.sourceSession(ACTOR, id, { agent: true });
    expect(w.store.row(id).sessionId).toBe(r.sessionId);
    w.port.session = "active";
    await w.settle(id);
    await w.settle(id);
    expect(w.stepStatus(id, "PREFLIGHT")).toBe("WAITING_APPROVAL");
    const check = (await w.view(id)).steps.find((c) => c.key === "PREFLIGHT")!.gate!.checks.find((c) => c.id === "preflight.scope-changed")!;
    expect(check).toMatchObject({ code: "preflight.scope-changed", ackable: true, params: { items: ["shop"] } });
  });
});

describe("a server whose run was given back gets a new run", () => {
  it("recreate makes a new queued run with the same frozen inputs and binding; any other run is refused", async () => {
    const w = new RunWorld();
    w.port.plan_ = fleet(BASE);
    const id = await w.create({ scope: { sourceServers: ["srvA"] }, campaign: "move-1" });
    await expect(w.service.recreate(ACTOR, id)).rejects.toThrow(/run-not-recreatable/);
    await w.service.abort(ACTOR, id, { confirmName: id });
    await w.settle(id);
    expect(w.status(id)).toBe("ABORTED");
    const made = await w.service.recreate(ACTOR, id);
    expect(made.id).not.toBe(id);
    expect(w.status(made.id)).toBe("QUEUED");
    const row = w.store.row(made.id);
    expect(row.campaign).toBe("move-1");
    expect(row.scopeBinding).toEqual(w.store.row(id).scopeBinding);
    expect(row.applyInput).toEqual(w.store.row(id).applyInput);
    expect(w.store.codes(made.id)).toContain("run.recreated");
  });
});
