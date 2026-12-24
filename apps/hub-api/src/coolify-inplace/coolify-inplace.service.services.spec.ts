import { Role } from "@prisma/client";
import { CoolifyInPlaceService } from "./coolify-inplace.service";
import { ownRemovals } from "./inplace-guard.testing";
import { Box, H, type BoxApp, type BoxDb, type BoxService } from "./inplace-box";
import { PlanSchema } from "./dto";

const ACTOR = "u1";

/** A Coolify one-click service with two containers: a web container that needs its database, and the database. */
const blog = (over: Partial<BoxService> = {}): BoxService => ({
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
    {
      service: "ghost",
      ctrId: H("5"),
      ctrName: "ghost-svcuuid",
      image: "ghost:5",
      mounts: [{ type: "volume", source: "svcuuid_content", dest: "/var/lib/ghost/content", rw: true }],
      networks: [
        { name: "svcuuid", aliases: ["ghost", "aabbccddeeff"] },
        { name: "coolify", aliases: ["ghost"] },
      ],
    },
    {
      service: "db",
      ctrId: H("6"),
      ctrName: "db-svcuuid",
      image: "postgres:16",
      mounts: [{ type: "volume", source: "svcuuid_pgdata", dest: "/var/lib/postgresql/data", rw: true }],
      networks: [{ name: "svcuuid", aliases: ["db"] }],
      restart: "always",
    },
  ],
  ...over,
});

/** A stateless service: one container, no data, no published port. It can run next to Coolify's. */
const stateless = (): BoxService =>
  blog({
    appId: "appstl",
    itemRef: "service:s1:stluuid",
    name: "status",
    hosts: ["status.example.com"],
    project: "tugra_appstl",
    compose: [{ service: "web", image: "nginx:1.27" }],
    composeVolumes: [],
    members: [{ service: "web", ctrId: H("7"), ctrName: "web-stluuid", image: "nginx:1.27", networks: [{ name: "stluuid", aliases: ["web"] }] }],
  });

/** A stateless service with a database-like member that keeps nothing on a volume (a cache). */
const statelessRedis = (): BoxService =>
  blog({
    appId: "appstl",
    itemRef: "service:s1:stluuid",
    name: "status",
    hosts: ["status.example.com"],
    project: "tugra_appstl",
    compose: [
      { service: "web", image: "nginx:1.27", dependsOn: ["cache"] },
      { service: "cache", image: "redis:7" },
    ],
    composeVolumes: [],
    members: [
      { service: "web", ctrId: H("7"), ctrName: "web-stluuid", image: "nginx:1.27", networks: [{ name: "stluuid", aliases: ["web"] }] },
      { service: "cache", ctrId: H("9"), ctrName: "cache-stluuid", image: "redis:7", networks: [{ name: "stluuid", aliases: ["cache"] }] },
    ],
  });

const web: BoxApp = { appId: "appweb", itemRef: "app:s1:webuuid", name: "web", host: "web.example.com", ctrId: H("a"), ctrName: "webuuid-20261125T101010", image: "webuuid:aaa111" };

function build(o: { role?: Role | null; services?: BoxService[]; apps?: BoxApp[]; dbs?: BoxDb[] } = {}) {
  const box = new Box();
  for (const a of o.apps ?? []) box.add(a);
  for (const d of o.dbs ?? []) box.addDb(d);
  for (const s of o.services ?? [blog()]) box.addService(s);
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
      findMany: jest.fn(async () => [...rows.values()].map((r) => ({ ...r, createdAt: new Date("2026-11-26T10:00:00Z"), finishedAt: null }))),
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
  return { svc, box, rows, audit };
}
type T = ReturnType<typeof build>;

const plan = (t: T) => t.svc.plan(ACTOR, PlanSchema.parse({ serverId: "srv1", opId: "op1" }));
const swapOk = async (t: T) => {
  const p = await plan(t);
  await t.svc.test(ACTOR, p.id);
  return t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
};
const itemsOf = (t: T): Array<Record<string, unknown>> => [...t.rows.values()][0].items as Array<Record<string, unknown>>;
const at = (t: T, e: string): number => t.box.events.indexOf(e);

describe("plan: every container of the service is mapped", () => {
  it("maps both containers in start order (the database first), shares data so it is switched, and keeps no ids or names in the view", async () => {
    const t = build();
    const v = await plan(t);
    expect(v.items).toHaveLength(1);
    const it = v.items[0];
    expect(it).toMatchObject({ itemRef: "service:s1:svcuuid", name: "blog", kind: "service", exclusive: true, buildMode: "reuse-image" });
    expect(it.skipped).toBeUndefined();
    expect(it.members).toEqual([
      { name: "db", ready: "pending" },
      { name: "ghost", ready: "pending" },
    ]);
    expect(it.domains.map((d) => d.host)).toEqual(["blog.example.com"]);
    expect(JSON.stringify(v)).not.toMatch(/[0-9a-f]{64}|ghost-svcuuid|svcuuid_|sha256|tugra_appsvc/);
    // reading changes nothing on the box
    expect(t.box.events).toEqual([]);
  });
  it("the stored item records which Coolify container is which compose service, their volume aliases and the databases to check", async () => {
    const t = build();
    await plan(t);
    const stored = itemsOf(t)[0] as { members: Array<Record<string, unknown>>; project: string };
    expect(stored.project).toBe("tugra_appsvc");
    expect(stored.members.map((m) => m.service)).toEqual(["db", "ghost"]);
    expect(stored.members[0]).toMatchObject({ engine: "POSTGRES", volumes: [{ from: "svcuuid_pgdata", to: "tugra_appsvc_pgdata", key: "pgdata" }] });
    expect(stored.members[1]).toMatchObject({ volumes: [{ from: "svcuuid_content", to: "tugra_appsvc_content", key: "content" }] });
    expect(stored.members[1].engine).toBeUndefined();
  });
  it("keeps Coolify's network names: the per-service network under the container name, the proxy network left to Tugra's routing", async () => {
    const t = build();
    await plan(t);
    const stored = itemsOf(t)[0] as { networksWanted: Array<{ network: string; service: string; aliases: string[] }> };
    expect(stored.networksWanted).toEqual(
      expect.arrayContaining([
        { network: "svcuuid", service: "ghost", aliases: ["ghost-svcuuid"] },
        { network: "svcuuid", service: "db", aliases: ["db-svcuuid"] },
      ]),
    );
    expect(stored.networksWanted).toHaveLength(2); // the compose service name and the short id are not repeated, "coolify" is not carried
  });
  it("a service with no domain (a worker stack) is never started beside Coolify's copy: Coolify's stops and Tugra's starts at the switch, member by member", async () => {
    const t = build({ services: [{ ...stateless(), hosts: [] }] });
    const p = await plan(t);
    expect(p.items[0]).toMatchObject({ kind: "service", afterSwitch: true });
    expect(p.items[0].skipped).toBeUndefined();
    const tested = await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraSvcRunning.has("appstl")).toBe(false); // would work twice beside Coolify's
    expect(tested.items[0].members).toEqual([{ name: "web", ready: "pending" }]);
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(at(t, "coolify-ctr:stop:web-stluuid")).toBeGreaterThan(-1);
    expect(at(t, "coolify-ctr:stop:web-stluuid")).toBeLessThan(at(t, "tugra-svc:start:appstl"));
    expect(v.items[0].members).toEqual([{ name: "web", ready: "ok", spec: { state: "same" } }]);
  });
  it("a service with no domain that does not come up is put back, Coolify's containers run again", async () => {
    const t = build({ services: [{ ...stateless(), hosts: [] }] });
    t.box.svcExits.add("appstl:web");
    const v = await swapOk(t);
    expect(v).toMatchObject({ status: "FAILED", failureCode: "service_not_ready" });
    expect(t.box.ctrs.get(H("7"))!.running).toBe(true);
  });
  it("a service with no domain is still taken over (an internal service is not a skipped app)", async () => {
    const t = build({ services: [blog({ hosts: [] })] });
    const v = await plan(t);
    expect(v.items[0].skipped).toBeUndefined();
    expect(v.items[0].issues).toBeUndefined();
  });
  it("a service that shares no data and publishes no port runs alongside; a published host port makes it exclusive", async () => {
    const a = build({ services: [stateless()] });
    expect((await plan(a)).items[0].exclusive).toBeUndefined();
    const s = stateless();
    s.members[0].published = 1;
    const b = build({ services: [s] });
    expect((await plan(b)).items[0].exclusive).toBe(true);
  });
  it("a bind mount of a host folder is carried by the volume the import made of it, and a read-only config file needs no counterpart", async () => {
    const s = blog();
    s.members[0].mounts = [
      { type: "bind", source: "/data/coolify/services/svcuuid/uploads", dest: "/var/lib/ghost/content", rw: true },
      { type: "bind", source: "/data/coolify/services/svcuuid/ghost.cfg", dest: "/etc/ghost.cfg", rw: false },
    ];
    const t = build({ services: [s] });
    const v = await plan(t);
    expect(v.items[0].skipped).toBeUndefined();
    const stored = itemsOf(t)[0] as { members: Array<{ service: string; binds: unknown[] }> };
    expect(stored.members.find((m) => m.service === "ghost")!.binds).toEqual([{ from: "/data/coolify/services/svcuuid/uploads", to: "tugra_appsvc_content", key: "content" }]);
  });

  it("leaves the whole service out when a container has no compose service of the Tugra app (a dropped member), with the reason", async () => {
    const s = blog();
    s.members.push({ service: "worker", ctrId: H("8"), ctrName: "worker-svcuuid", image: "ghost:5" });
    const t = build({ services: [s] });
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["service_member_unmapped"] });
  });
  it("a container without the compose service label cannot be mapped", async () => {
    const s = blog();
    s.members[0].noLabel = true;
    const t = build({ services: [s] });
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: expect.arrayContaining(["service_member_unmapped", "service_member_absent"]) });
  });
  it("a compose service Coolify runs no container for is a member that is absent", async () => {
    const s = blog();
    s.compose.push({ service: "cache", image: "redis:7" });
    const t = build({ services: [s] });
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["service_member_absent"] });
  });
  it("two containers for one compose service are ambiguous", async () => {
    const s = blog();
    s.members.push({ service: "ghost", ctrId: H("9"), ctrName: "ghost-2-svcuuid", image: "ghost:5" });
    const t = build({ services: [s] });
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["service_member_ambiguous"] });
  });
  it("a service the Tugra app builds or writes with a variable image cannot be reused", async () => {
    const a = blog();
    a.compose[0].image = null;
    expect((await plan(build({ services: [a] }))).items[0]).toMatchObject({ skipped: true, issues: ["service_image_differs"] });
    const b = blog();
    b.compose[0].image = "ghost:${GHOST_TAG}";
    expect((await plan(build({ services: [b] }))).items[0]).toMatchObject({ skipped: true, issues: ["service_image_differs"] });
  });
  it("a tag that now points at another image than the container runs, or is gone from the box, no longer keeps the service out: the test gives the container's own image a name of its own", async () => {
    const t = build();
    t.box.imageIds.set("ghost:5", `sha256:${H("f")}`);
    expect((await plan(t)).items[0].skipped).toBeUndefined();
    const u = build();
    u.box.missingImages.add("postgres:16");
    expect((await plan(u)).items[0].skipped).toBeUndefined();
  });
  it("a writable volume or folder with no counterpart in the compose app keeps the service out: starting without its data would be worse", async () => {
    const a = blog();
    a.members[0].mounts = [...(a.members[0].mounts ?? []), { type: "volume", source: "svcuuid_extra", dest: "/extra", rw: true }];
    expect((await plan(build({ services: [a] }))).items[0]).toMatchObject({ skipped: true, issues: ["volume_unmapped"] });
    const b = blog();
    b.members[0].mounts = [...(b.members[0].mounts ?? []), { type: "bind", source: "/srv/x", dest: "/x", rw: true }];
    expect((await plan(build({ services: [b] }))).items[0]).toMatchObject({ skipped: true, issues: ["bind_unmapped"] });
  });
  it("an anonymous volume declared by the compose where Coolify's container holds data is refused", async () => {
    const a = blog();
    a.compose[0].named = [];
    a.compose[0].anonymous = ["/var/lib/ghost/content"];
    expect((await plan(build({ services: [a] }))).items[0]).toMatchObject({ skipped: true, issues: ["volume_unmapped"] });
  });
  it("a network name that cannot be carried is an issue, never a quiet loss", async () => {
    const s = blog();
    s.members[0].networks = [{ name: "Odd_Net", aliases: [] }];
    expect((await plan(build({ services: [s] }))).items[0]).toMatchObject({ skipped: true, issues: ["service_networks_unmapped"] });
  });
  it("a compose app the takeover cannot drive (a git compose, an adopted project) is left out", async () => {
    const t = build({ services: [blog({ usable: false })] });
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["service_compose_unsupported"] });
  });
  it("a service whose containers are not running is left out with container_absent", async () => {
    const t = build();
    for (const m of t.box.services[0].members) t.box.ctrs.get(m.ctrId)!.running = false;
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["container_absent"] });
  });
  it("a service whose containers keep restarting is left out with container_restarting", async () => {
    const t = build();
    for (const m of t.box.services[0].members) t.box.ctrs.get(m.ctrId)!.restarting = true;
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: ["container_restarting"] });
  });
  it.each([["restarting", "container_restarting"], ["paused", "container_paused"]] as const)("one %s part of a service is named as that, not as a part Coolify does not run", async (state, issue) => {
    const t = build();
    t.box.ctrs.get(t.box.services[0].members[1].ctrId)![state] = true;
    expect((await plan(t)).items[0]).toMatchObject({ skipped: true, issues: [issue] });
  });
  it("a part Coolify runs no container for keeps its own reason next to a restarting one", async () => {
    const s = blog();
    s.compose.push({ service: "cache", image: "redis:7" });
    const t = build({ services: [s] });
    t.box.ctrs.get(t.box.services[0].members[1].ctrId)!.restarting = true;
    const got = (await plan(t)).items[0].issues ?? [];
    expect([...got].sort()).toEqual(["container_restarting", "service_member_absent"]);
  });
  it("the other items are planned as before when one service is left out", async () => {
    const s = blog();
    s.compose.push({ service: "cache", image: "redis:7" });
    const t = build({ services: [s, stateless()], apps: [web] });
    const v = await plan(t);
    expect(Object.fromEntries(v.items.map((i) => [i.itemRef, !!i.skipped]))).toEqual({ "app:s1:webuuid": false, "service:s1:svcuuid": true, "service:s1:stluuid": false });
  });
  it("rebuilding a service with Tugra is not a thing: only apps are in the rebuild list", async () => {
    const t = build();
    await expect(t.svc.plan(ACTOR, PlanSchema.parse({ serverId: "srv1", opId: "op1", rebuild: ["service:s1:svcuuid"] }))).rejects.toMatchObject({ response: { code: "takeover_unknown_item" } });
  });
  it("audits the plan with counts only", async () => {
    const t = build({ services: [blog(), stateless()] });
    await plan(t);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.plan", meta: expect.objectContaining({ services: 2, apps: 0 }) }));
  });
});

describe("test: data and images reused in place", () => {
  it("aliases every volume to the Coolify volume (no copy) stamped for compose, adopts the stack, reads the database's yardstick and starts nothing next to Coolify's", async () => {
    const t = build();
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.status).toBe("TESTING");
    expect(t.box.svcAliases.get("tugra_appsvc_pgdata")).toEqual({ kind: "volume", from: "svcuuid_pgdata", project: "tugra_appsvc", key: "pgdata" });
    expect(t.box.svcAliases.get("tugra_appsvc_content")).toMatchObject({ from: "svcuuid_content" });
    expect(t.box.events).toContain("compose-adopt:appsvc");
    expect(t.box.tugraSvcRunning.size).toBe(0);
    expect(t.box.ctrs.get(H("5"))!.running && t.box.ctrs.get(H("6"))!.running).toBe(true);
    expect(itemsOf(t)[0]).toMatchObject({ state: "prepared", members: [{ dbBefore: { state: "ok", level: "counts" } }, {}] });
  });
  it("a host folder becomes a bind volume on that same folder", async () => {
    const s = blog();
    s.members[0].mounts = [{ type: "bind", source: "/data/coolify/services/svcuuid/uploads", dest: "/var/lib/ghost/content", rw: true }];
    const t = build({ services: [s] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.svcAliases.get("tugra_appsvc_content")).toMatchObject({ kind: "bind", from: "/data/coolify/services/svcuuid/uploads" });
  });
  it("a Tugra volume that already exists and is not the alias keeps the service out", async () => {
    const t = build();
    t.box.svcAliases.set("tugra_appsvc_pgdata", { kind: "volume", from: "another", project: "x", key: "pgdata" });
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["volume_alias_foreign"] });
    expect(t.box.events).not.toContain("compose-adopt:appsvc");
  });
  it("a Coolify volume that is gone keeps the service out", async () => {
    const t = build();
    const p = await plan(t);
    t.box.volumes.delete("svcuuid_content");
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["volume_alias_failed"] });
  });
  it("an image that moved between the plan and the test is kept by a local tag of the id the container runs, before any volume is touched", async () => {
    const t = build();
    const p = await plan(t);
    t.box.imageIds.set("postgres:16", `sha256:${H("f")}`);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].skipped).toBeUndefined();
    expect(t.box.localTags.get(`localhost/tugra-exact/service-appsvc:${"e".repeat(12)}`)).toBe(`sha256:${H("e")}`);
    expect(t.box.events.indexOf("exact:service:appsvc")).toBeLessThan(t.box.events.findIndex((e) => e.startsWith("svc-alias:")));
  });
  it("a database-like container that cannot be read the way its engine is checked keeps the service out: a switch nobody could verify would be a guess", async () => {
    const t = build();
    t.box.dbReadFails.add(H("6"));
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["db_verify_failed"] });
  });
  it("a stateless service runs next to Coolify's, is waited for member by member, and its domain is tested dark against what Coolify answered", async () => {
    const t = build({ services: [stateless()] });
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraSvcRunning.has("appstl")).toBe(true);
    expect(v.items[0].members).toEqual([{ name: "web", ready: "ok", spec: { state: "same" } }]);
    expect(v.items[0].domains[0]).toMatchObject({ host: "status.example.com", tempCheck: "ok" });
    expect(t.box.ctrs.get(H("7"))!.running).toBe(true);
  });
  it("a stateless service whose page differs through Tugra fails its test and the swap is refused", async () => {
    const t = build({ services: [stateless()] });
    t.box.differs.add("status.example.com");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0].domains[0].tempCheck).toBe("pending"); // inside the window it is tested again, not failed
    t.box.clock = new Date(t.box.clock.getTime() + 4 * 60_000);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0].domains[0].tempCheck).toBe("failed");
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_test_failed", host: "status.example.com" } });
    expect(t.box.coolifyProxy.running).toBe(true);
  });
  it("a stateless service whose container exits is left out and its stack is stopped again", async () => {
    const t = build({ services: [stateless()] });
    t.box.svcExits.add("appstl:web");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
    expect(t.box.tugraSvcRunning.has("appstl")).toBe(false);
  });
  it("a stack Tugra could not start is left out, stopped, with its reason", async () => {
    const t = build({ services: [stateless()] });
    t.box.failAdopted.add("appstl");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
  });
  it("a container that keeps restarting is not ready (one running look cannot tell)", async () => {
    const t = build({ services: [stateless()] });
    t.box.svcCrashLoop.add("appstl:web");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
    expect(t.box.sleeps).toBeGreaterThan(0);
  });
  it("can be pressed again without repeating what is done", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.events.filter((e) => e === "compose-adopt:appsvc")).toHaveLength(1);
    expect(t.box.events.filter((e) => e.startsWith("svc-alias:"))).toHaveLength(2);
  });
});

describe("swap: in dependency order, with readiness", () => {
  it("stops dependents before the database, the database last, switches the network names, starts the stack and checks every container and the database", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(v.failureCode).toBeNull();
    // Coolify's side: the web container (the dependent) stops before the database, and the database's yardstick is read again before it stops
    expect(at(t, "coolify-ctr:stop:ghost-svcuuid")).toBeGreaterThanOrEqual(0);
    expect(at(t, "coolify-ctr:stop:ghost-svcuuid")).toBeLessThan(at(t, "dbfp"));
    expect(at(t, "dbfp")).toBeLessThan(at(t, "coolify-ctr:stop:db-svcuuid"));
    // Tugra's side: the network names first, then the stack on the data, then Coolify's proxy goes
    expect(at(t, "coolify-ctr:stop:db-svcuuid")).toBeLessThan(at(t, "networks:appsvc:2"));
    expect(at(t, "networks:appsvc:2")).toBeLessThan(at(t, "tugra-svc:start:appsvc"));
    expect(at(t, "tugra-svc:start:appsvc")).toBeLessThan(at(t, "coolify-proxy:stop"));
    expect(t.box.netRows.get("appsvc")).toHaveLength(2);
    expect(t.box.tugraSvcRunning.get("appsvc")).toHaveLength(2);
    // every Coolify container is stopped with its restart policy off (a reboot must not bring it back beside Tugra's)
    for (const id of [H("5"), H("6")]) expect(t.box.ctrs.get(id)).toMatchObject({ running: false, restart: "no" });
    expect(v.items[0].members).toEqual([
      { name: "db", ready: "ok", verify: { level: "counts", state: "ok" }, spec: { state: "same" } },
      { name: "ghost", ready: "ok", spec: { state: "same" } },
    ]);
    expect(v.items[0].domains[0]).toMatchObject({ finalCheck: "ok", cert: "fallback" });
  });
  it("each of Tugra's running containers is read back next to Coolify's; what Coolify added beyond the compose file is named on the member, never a value", async () => {
    const t = build({ services: [blog({ members: blog().members.map((m) => (m.service === "ghost" ? { ...m, run: { env: ["SERVICE_URL_GHOST=https://blog.example.com", "COOLIFY_CONTAINER_NAME=ghost-svcuuid"], host: { CapAdd: ["SYS_PTRACE"] } } } : m)) })] });
    // Tugra's ghost runs from the compose file alone
    t.box.tugraSvcDrift.set("appsvc:ghost", { env: [], host: {} });
    const v = await swapOk(t);
    // a warning, not a rollback: the service is up and its database answers the same
    expect(v.status).toBe("SWAPPED");
    const ghost = v.items[0].members?.find((m) => m.name === "ghost");
    // Coolify's own variables (COOLIFY_*, SERVICE_URL_*) are never carried to a service, so they are not named; a capability Coolify added is
    expect(ghost?.spec).toEqual({ state: "differs", flags: ["cap-add"] });
    expect(JSON.stringify(v.items[0].members)).not.toContain("https://");
  });
  it("the database is checked against the yardstick read right before it stopped, not the one from the test", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.events.length = 0;
    await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.events.filter((e) => e === "dbfp")).toHaveLength(2); // once before it stops, once after Tugra's runs
  });
  it("a service that never ran next to Coolify's does not start twice: the box would refuse two containers on one writable volume", async () => {
    const t = build();
    await expect(swapOk(t)).resolves.toMatchObject({ status: "SWAPPED" });
  });
  it("a stateless service ran alongside and nothing was shared: Coolify's copy is stopped only once Tugra's proxy serves it, so it never runs twice after the switch", async () => {
    const t = build({ services: [stateless()] });
    const v = await swapOk(t);
    expect(v.status).toBe("SWAPPED");
    const stops = t.box.events.map((e, n) => [e, n] as const).filter(([e]) => e.startsWith("coolify-ctr:stop"));
    expect(stops.length).toBeGreaterThan(0);
    expect(stops.every(([, n]) => n > t.box.events.indexOf("proxy:start:public"))).toBe(true);
  });
  it("a stateless service takes on Coolify's network names at the switch, is recreated on them and waited for, before the proxies change", async () => {
    const t = build({ services: [stateless()] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.netRows.get("appstl")).toEqual([]); // beside Coolify's copy during the test it holds no Coolify names
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(t.box.netRows.get("appstl")).toHaveLength(1);
    expect(t.box.tugraSvcRunning.get("appstl")).toHaveLength(1); // the running stack was started with them
    expect(at(t, "networks:appstl:1")).toBeLessThan(at(t, "tugra-svc:start:appstl"));
    expect(at(t, "tugra-svc:start:appstl")).toBeLessThan(at(t, "coolify-proxy:stop"));
    // Coolify's copy stops only after Tugra's proxy took the ports
    expect(t.box.events.findIndex((e) => e.startsWith("coolify-ctr:stop"))).toBeGreaterThan(at(t, "proxy:start:public"));
    expect(v.items[0].members).toEqual([{ name: "web", ready: "ok", spec: { state: "same" } }]);
  });
  it("network names the hub refuses for a stateless service put the switch back before the ports change", async () => {
    const t = build({ services: [stateless()] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failComposeNetworks = true;
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("exclusive_start_failed");
    expect(t.box.events).not.toContain("coolify-proxy:stop");
    expect(t.box.tugraSvcRunning.size).toBe(0);
    expect(t.box.ctrs.get(H("7"))!.running).toBe(true);
  });
  it("a stateless service that does not come up ready on the names puts the switch back and the names go back", async () => {
    const t = build({ services: [stateless()] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.svcExits.add("appstl:web");
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.failureCode).toBe("service_not_ready");
    expect(t.box.netRows.get("appstl")).toEqual([]);
    expect(t.box.tugraSvcRunning.size).toBe(0);
  });
  it("give back puts a stateless service's own network rows back", async () => {
    const s = { ...stateless(), networks: [{ network: "private-net", service: "web", aliases: ["w"] }] };
    const t = build({ services: [s] });
    const p = await swapOk(t);
    expect(t.box.netRows.get("appstl")!.length).toBeGreaterThan(1);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.netRows.get("appstl")).toEqual([{ network: "private-net", service: "web", aliases: ["w"] }]);
  });
  it("a stateless service is started next to Coolify's only when the box has the memory for all its containers again; otherwise it is switched", async () => {
    const MiB = 1024 ** 2;
    const use = new Map([[H("7"), 300 * MiB], [H("9"), 300 * MiB]]);
    const short = build({ services: [statelessRedis()] });
    short.box.memory = { avail: 800 * MiB, total: 4096 * MiB, use }; // 800 - (300 + 300) leaves under 256 MiB
    const p = await plan(short);
    const v = await short.svc.test(ACTOR, p.id);
    expect(v.items[0]).toMatchObject({ afterSwitch: true, switchReason: "memory" });
    expect(short.box.tugraSvcRunning.size).toBe(0);
    expect((await short.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).status).toBe("SWAPPED");
    const room = build({ services: [statelessRedis()] });
    room.box.memory = { avail: 2048 * MiB, total: 4096 * MiB, use };
    const q = await plan(room);
    const w = await room.svc.test(ACTOR, q.id);
    expect(w.items[0].switchReason).toBeUndefined();
    expect(room.box.tugraSvcRunning.size).toBe(1);
  });
  it("a stateless service with a database-like member is checked at the switch and reaches VERIFIED", async () => {
    const t = build({ services: [statelessRedis()] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.events.length = 0;
    const sw = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(sw.status).toBe("SWAPPED");
    expect(t.box.events.filter((e) => e === "dbfp")).toHaveLength(2); // Coolify's now, Tugra's after
    expect(at(t, "dbfp")).toBeLessThan(at(t, "coolify-proxy:stop"));
    expect(sw.items[0].members).toEqual([
      { name: "cache", ready: "ok", verify: { level: "alive", state: "ok" }, spec: { state: "same" } },
      { name: "web", ready: "ok", spec: { state: "same" } },
    ]);
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("VERIFIED");
  });
  it("a stateless service whose database-like member looks different through Tugra's container is put back", async () => {
    const t = build({ services: [statelessRedis()] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.dbReadFails.add(H("9"));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("service_verify_failed");
    expect(t.box.events).not.toContain("coolify-proxy:stop");
    expect(t.box.tugraSvcRunning.size).toBe(0);
  });
  it("a service's database that Tugra's container refuses the login of, or that never opens, is put back by its fixed reason, and its engine got time to open", async () => {
    for (const cause of ["dbLoginRefused", "dbNotReady"] as const) {
      const t = build();
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      t.box.dbfpWaits.length = 0;
      t.box[cause].add(t.box.services[0].appId);
      const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
      expect(v.status).toBe("FAILED");
      expect(v.failureCode).toBe("service_verify_failed");
      expect(Math.max(...t.box.dbfpWaits)).toBeGreaterThan(0); // the check after the start waits (bounded), it does not read once
      expect(t.box.tugraSvcRunning.size).toBe(0);
      expect(t.box.ctrs.get(H("6"))!.running).toBe(true);
    }
  });
  it("a container of the stack that does not come up ready puts everything back: Coolify's containers run again with their policy, Tugra's stack stops, the names go back", async () => {
    const t = build();
    t.box.svcUnhealthy.add("appsvc:ghost");
    const v = await swapOk(t);
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("service_not_ready");
    expect(t.box.tugraSvcRunning.size).toBe(0);
    expect(t.box.ctrs.get(H("6"))).toMatchObject({ running: true, restart: "always" });
    expect(t.box.ctrs.get(H("5"))).toMatchObject({ running: true, restart: "unless-stopped" });
    expect(t.box.netRows.get("appsvc")).toEqual([]);
    expect(t.box.coolifyProxy.running).toBe(true);
    // the database started before the web container, as it was found
    const log = t.box.events.filter((e) => e.startsWith("coolify-ctr:start"));
    expect(log).toEqual(["coolify-ctr:start:db-svcuuid", "coolify-ctr:start:ghost-svcuuid"]);
  });
  it("a container that exits ends the wait at once", async () => {
    const t = build();
    t.box.svcExits.add("appsvc:ghost");
    const before = t.box.sleeps;
    const v = await swapOk(t);
    expect(v.failureCode).toBe("service_not_ready");
    expect(t.box.sleeps - before).toBeLessThan(5);
  });
  it("a container that keeps restarting is not ready and everything is put back", async () => {
    const t = build();
    t.box.svcCrashLoop.add("appsvc:db");
    const v = await swapOk(t);
    expect(v.failureCode).toBe("service_not_ready");
    expect(t.box.ctrs.get(H("6"))!.running).toBe(true);
  });
  it("a database that does not look the same through Tugra's container is put back with its data untouched", async () => {
    const t = build();
    t.box.dbDiffers.add("appsvc:db");
    const v = await swapOk(t);
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("service_verify_failed");
    expect(t.box.tugraSvcRunning.size).toBe(0);
    expect(t.box.ctrs.get(H("6"))!.running).toBe(true);
    expect(t.box.netRows.get("appsvc")).toEqual([]);
  });
  it("a database whose yardstick cannot be read again at the swap ends FAILED before anything of Coolify's database stopped", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.dbReadFails.add(H("6"));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("service_verify_failed");
    expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(true); // the web container had stopped; it runs again
    expect(t.box.ctrs.get(H("6"))!.running).toBe(true);
    expect(t.box.ctrs.get(H("5"))!.running).toBe(true);
    expect(t.box.ctrs.get(H("5"))!.restart).toBe("unless-stopped");
    expect(t.box.tugraSvcRunning.size).toBe(0);
  });
  it("a stack Tugra will not start puts everything back", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failAdopted.add("appsvc");
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.failureCode).toBe("exclusive_start_failed");
    expect(t.box.ctrs.get(H("6"))).toMatchObject({ running: true, restart: "always" });
    expect(t.box.netRows.get("appsvc")).toEqual([]);
  });
  it("network attachments the hub refuses put everything back before the stack starts", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failComposeNetworks = true;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.failureCode).toBe("exclusive_start_failed");
    expect(t.box.events).not.toContain("tugra-svc:start:appsvc");
    expect(t.box.ctrs.get(H("5"))!.running).toBe(true);
    expect(t.box.ctrs.get(H("6"))!.running).toBe(true);
  });
  it("a container that will not stop aborts: the ones already stopped run again with their recorded policy", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failStopCtr.add(H("6"));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.failureCode).toBe("exclusive_stop_failed");
    expect(t.box.ctrs.get(H("5"))).toMatchObject({ running: true, restart: "unless-stopped" });
    expect(t.box.ctrs.get(H("6"))).toMatchObject({ running: true, restart: "always" });
    expect(t.box.events).not.toContain("tugra-svc:start:appsvc");
  });
  it("a restart policy that cannot be turned off stops nothing", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.failPolicyNo.add(H("5"));
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.failureCode).toBe("exclusive_policy_failed");
    expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
    expect(t.box.ctrs.get(H("5"))!.running).toBe(true);
  });
  it("a service that talks to a database taken over in place starts after that database and its Coolify side goes quiet first", async () => {
    const db: BoxDb = { dbId: "dbpg", itemRef: "database:s1:pguuid", name: "pg", engine: "POSTGRES", ctrId: H("c"), ctrName: "pguuid", image: "postgres:16", dataMount: "/var/lib/postgresql/data", mounts: [{ type: "volume", source: "pguuid-data", dest: "/var/lib/postgresql/data", rw: true }], volumes: [] };
    const t = build({ services: [stateless()], dbs: [db] });
    t.box.mentions.add("appstl");
    const p = await plan(t);
    expect(p.items.find((i) => i.kind === "service")).toMatchObject({ afterSwitch: true });
    await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraSvcRunning.size).toBe(0); // not started next to Coolify's: the database is not there for it yet
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(at(t, "coolify-ctr:stop:web-stluuid")).toBeLessThan(at(t, "coolify-ctr:stop:pguuid"));
    expect(at(t, "tugra-db:start:dbpg")).toBeLessThan(at(t, "tugra-svc:start:appstl"));
  });
  it("is owner-only and needs the typed name", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "wrong" })).rejects.toMatchObject({ status: 400 });
  });
  it("audits the swap with counts only", async () => {
    const t = build();
    await swapOk(t);
    const call = (t.audit.log.mock.calls as unknown as Array<[{ action: string; meta: Record<string, unknown> }]>).find((c) => c[0].action === "coolify.takeover.swap")![0];
    expect(call.meta).toMatchObject({ apps: 1, switched: 1 });
    expect(JSON.stringify(call)).not.toMatch(/svcuuid|[0-9a-f]{64}/);
  });
});

describe("verify and give back", () => {
  it("is verified only when every container is ready, the database was checked and every domain holds a new certificate", async () => {
    const t = build();
    const p = await swapOk(t);
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("VERIFIED");
    expect(v.items[0].domains[0].cert).toBe("issued");
    expect(v.items[0].members!.every((m) => m.ready === "ok")).toBe(true);
  });
  it("a container that goes down after the switch is a visible failure and the takeover is not verified", async () => {
    const t = build();
    const p = await swapOk(t);
    t.box.svcExits.add("appsvc:ghost");
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.status).toBe("SWAPPED");
    expect(v.failureCode).toBe("service_not_ready");
    expect(v.items[0].members).toEqual(expect.arrayContaining([expect.objectContaining({ name: "ghost", ready: "failed" })]));
    t.box.svcExits.delete("appsvc:ghost");
    const again = await t.svc.verify(ACTOR, p.id);
    expect(again.status).toBe("VERIFIED");
    expect(again.failureCode).toBeNull();
  });
  it("a look that cannot be made says nothing: a container is not marked failed because the box did not answer", async () => {
    const t = build();
    const p = await swapOk(t);
    const orig = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, script: string) => (script.includes("TUGRA_IP_SVC_END") ? { exitCode: 0, output: "cut" } : orig(s, script));
    const v = await t.svc.verify(ACTOR, p.id);
    expect(v.items[0].members!.every((m) => m.ready === "ok")).toBe(true);
  });
  it("give back restores every Coolify container of the service with its recorded policy, databases first, after Tugra's stack stopped and its network names went back", async () => {
    const t = build();
    const p = await swapOk(t);
    t.box.events.length = 0;
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.ctrs.get(H("5"))).toMatchObject({ running: true, restart: "unless-stopped" });
    expect(t.box.ctrs.get(H("6"))).toMatchObject({ running: true, restart: "always" });
    expect(t.box.tugraSvcRunning.size).toBe(0);
    expect(t.box.netRows.get("appsvc")).toEqual([]);
    expect(at(t, "tugra-app:stop:appsvc")).toBeLessThan(at(t, "coolify-ctr:start:db-svcuuid"));
    expect(at(t, "coolify-ctr:start:db-svcuuid")).toBeLessThan(at(t, "coolify-ctr:start:ghost-svcuuid"));
    expect(at(t, "coolify-ctr:start:ghost-svcuuid")).toBeLessThan(at(t, "proxy:reverse"));
    expect(v.items[0].members).toEqual([{ name: "db", ready: "pending", verify: { level: "counts", state: "pending" } }, { name: "ghost", ready: "pending" }]);
    expect(v.items[0].domains[0]).toMatchObject({ finalCheck: "pending", cert: "pending" });
  });
  it("the network attachments the app had before the takeover come back, not an empty list", async () => {
    const s = blog({ networks: [{ network: "private-net", service: "db", aliases: ["pg"] }] });
    const t = build({ services: [s] });
    const p = await swapOk(t);
    expect(t.box.netRows.get("appsvc")).toHaveLength(3);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.netRows.get("appsvc")).toEqual([{ network: "private-net", service: "db", aliases: ["pg"] }]);
  });
  it("works from a takeover that was only tested: an exclusive service was never started, so only the dark proxy goes", async () => {
    const t = build();
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.events.some((e) => e.startsWith("coolify-ctr:"))).toBe(false);
    expect(t.box.ctrs.get(H("5"))!.running).toBe(true);
  });
  it("stops the stack of a stateless service that ran alongside", async () => {
    const t = build({ services: [stateless()] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraSvcRunning.has("appstl")).toBe(true);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.tugraSvcRunning.size).toBe(0);
  });
  it("network rows the hub refuses to restore never keep Coolify's containers down: they run first, the refusal is reported and the rows stay recorded", async () => {
    const t = build();
    const p = await swapOk(t);
    const orig = t.box.setComposeNetworks.bind(t.box);
    t.box.setComposeNetworks = async () => {
      throw new Error("hub busy");
    };
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.ctrs.get(H("5"))).toMatchObject({ running: true, restart: "unless-stopped" });
    expect(t.box.ctrs.get(H("6"))).toMatchObject({ running: true, restart: "always" });
    expect(t.box.netRows.get("appsvc")).toHaveLength(2); // not restored, and said so
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.give-back", meta: expect.objectContaining({ ok: true, networksNotRestored: 1 }) }));
    expect((itemsOf(t)[0] as { networksBefore?: unknown }).networksBefore).toBeDefined();
    t.box.setComposeNetworks = orig;
  });
  it("an automatic reversal after a service that is not ready starts Coolify's containers even when the network rows are refused", async () => {
    const t = build();
    t.box.svcUnhealthy.add("appsvc:ghost");
    const orig = t.box.setComposeNetworks.bind(t.box);
    let calls = 0;
    t.box.setComposeNetworks = async (u, id, rows) => {
      calls += 1;
      if (calls > 1) throw new Error("hub busy"); // the swap's own change goes through, the way back is refused
      return orig(u, id, rows);
    };
    const v = await swapOk(t);
    expect(v.status).toBe("FAILED");
    expect(v.failureCode).toBe("service_not_ready"); // not give_back_failed
    expect(t.box.ctrs.get(H("5"))!.running).toBe(true);
    expect(t.box.ctrs.get(H("6"))).toMatchObject({ running: true, restart: "always" });
    expect(at(t, "coolify-ctr:start:db-svcuuid")).toBeGreaterThanOrEqual(0);
  });
  it("a give-back that fails midway ends FAILED and pressing it again finishes the job", async () => {
    const t = build();
    const p = await swapOk(t);
    const orig = t.box.exec.bind(t.box);
    let fail = true;
    t.box.exec = async (s: string, script: string) => (fail && script.includes("start_one") ? { exitCode: 1, output: "" } : orig(s, script));
    const v1 = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v1.status).toBe("FAILED");
    expect(v1.failureCode).toBe("give_back_failed");
    fail = false;
    const v2 = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v2.status).toBe("GIVEN_BACK");
    expect(t.box.netRows.get("appsvc")).toEqual([]);
    expect(t.box.ctrs.get(H("6"))!.running).toBe(true);
  });
  it("no script of the service takeover removes, kills or prunes anything, or asks for an environment", async () => {
    const t = build({ services: [blog(), stateless()] });
    const p = await swapOk(t);
    await t.svc.verify(ACTOR, p.id);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    for (const raw of t.box.scripts) {
      const s = ownRemovals(raw);
      expect(s).not.toMatch(/docker\s+(rm|kill|prune|rmi|system|container\s+rm)\b/);
      expect(s).not.toMatch(/docker\s+volume\s+(rm|prune)/);
      // the one read of a container's variables is the run read-back, and it prints a salted hash per variable, never a value
      if (s.includes("TUGRA_IP_APPRUN")) for (const l of s.split("\n").filter((x) => /\.Env\b/.test(x))) expect(l).toMatch(/\| envh "\$1" i?env$/);
      else expect(s).not.toMatch(/\.Config\.Env|\.Env\b|--env|printenv/);
    }
  });
  it("a non-owner cannot touch a service takeover and a non-member cannot tell it exists", async () => {
    const a = build({ role: Role.ADMIN });
    await expect(plan(a)).rejects.toMatchObject({ status: 403 });
    const b = build({ role: null });
    await expect(plan(b)).rejects.toMatchObject({ status: 404 });
  });
});

describe("the exact image of a service's members", () => {
  const D1 = `sha256:${"1".repeat(64)}`;
  const D2 = `sha256:${"2".repeat(64)}`;
  it("each member is handed to the world with the image it runs and what the host reported for it, once the stack's images are known to be the same", async () => {
    const t = build({ services: [blog({ members: blog().members.map((m) => ({ ...m, repoDigests: m.service === "db" ? [`postgres@${D2}`] : [`ghost@${D1}`], version: m.service === "ghost" ? "5.82.0" : undefined })) })] });
    const p = await plan(t);
    expect(t.box.exactPins).toEqual([]);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.exactPins).toEqual([
      {
        kind: "service",
        id: "appsvc",
        members: [
          { service: "db", image: "postgres:16", repoDigests: [`postgres@${D2}`] },
          { service: "ghost", image: "ghost:5", repoDigests: [`ghost@${D1}`], version: "5.82.0" },
        ],
      },
    ]);
  });
  it("a stack whose members' images cannot be written (the compose names another repository) is left out: nothing is aliased or started", async () => {
    const t = build({ services: [blog({ members: blog().members.map((m) => ({ ...m, repoDigests: [`${m.image.split(":")[0]}@${D1}`] })) })] });
    t.box.exactAnswer = "refused";
    const v = await t.svc.test(ACTOR, (await plan(t)).id);
    expect(v.items[0]).toMatchObject({ skipped: true, issues: ["prepare_failed"] });
    expect(t.box.events.some((e) => e.startsWith("svc-alias:") || e.startsWith("tugra-svc:start"))).toBe(false);
  });
  describe("a member whose tag has moved on to a newer image gets a local tag of its own image (the Meilisearch case)", () => {
    const OLD = `sha256:${"5".repeat(64)}`;
    const NEWER = `sha256:${"6".repeat(64)}`;
    const refOf = (id: string): string => `localhost/tugra-exact/service-appsvc:${id.slice(7, 19)}`;
    const search = (): BoxService => blog({ compose: blog().compose.map((c) => (c.service === "ghost" ? { ...c, image: "getmeili/meilisearch:latest" } : c)), members: blog().members.map((m) => (m.service === "ghost" ? { ...m, image: "getmeili/meilisearch:latest", imageId: OLD, version: "v1.35.0" } : { ...m, repoDigests: [`postgres@${D2}`] })) });
    const moved = () => {
      const t = build({ services: [search()] });
      t.box.imageIds.set("getmeili/meilisearch:latest", NEWER);
      return t;
    };

    it("the moved member is tagged and handed to the world with its local ref; the digest-pinnable one keeps repo:tag@sha256", async () => {
      const t = moved();
      const v = await t.svc.test(ACTOR, (await plan(t)).id);
      expect(v.items[0].skipped).toBeUndefined();
      expect([...t.box.localTags]).toEqual([[refOf(OLD), OLD]]);
      expect(t.box.exactPins).toEqual([
        {
          kind: "service",
          id: "appsvc",
          members: [
            { service: "db", image: "postgres:16", repoDigests: [`postgres@${D2}`] },
            { service: "ghost", image: "getmeili/meilisearch:latest", version: "v1.35.0", local: refOf(OLD) },
          ],
        },
      ]);
      expect(v.items[0].exactImage).toEqual({ via: "local", version: "v1.35.0", members: ["ghost"] });
      expect(t.box.imagePins.has(OLD)).toBe(true);
    });

    it("the give-back takes the tag away with the pins", async () => {
      const t = moved();
      const p = await plan(t);
      await t.svc.test(ACTOR, p.id);
      await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
      expect(t.box.localTags.size).toBe(1);
      await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
      expect(t.box.localTags.size).toBe(0);
      expect(t.box.imagePins.size).toBe(0);
    });

    it("an image whose tag is still the same as the container's image and that names one digest is not tagged", async () => {
      const t = build({ services: [blog({ members: blog().members.map((m) => ({ ...m, repoDigests: [`${m.image.split(":")[0]}@${D1}`] })) })] });
      await t.svc.test(ACTOR, (await plan(t)).id);
      expect(t.box.localTags.size).toBe(0);
    });

    it("a tag that cannot be made leaves the service out, by the image pin code, before anything is written", async () => {
      const t = moved();
      t.box.failLocalTags.add(refOf(OLD));
      const v = await t.svc.test(ACTOR, (await plan(t)).id);
      expect(v.items[0]).toMatchObject({ skipped: true, issues: ["image_pin_failed"] });
      expect(t.box.exactPins).toEqual([]);
      expect(t.box.events.some((e) => e.startsWith("svc-alias:") || e.startsWith("tugra-svc:start"))).toBe(false);
    });

    it("a member whose running container is on another image id than Coolify's is named `image` on the member (a warning, like every other difference)", async () => {
      const t = build({ services: [blog()] });
      t.box.tugraSvcDrift.set("appsvc:ghost", { imageId: `sha256:${H("9")}` });
      const v = await swapOk(t);
      expect(v.status).toBe("SWAPPED");
      expect(v.items[0].members?.find((m) => m.name === "ghost")?.spec).toEqual({ state: "differs", flags: ["image"] });
      expect(v.items[0].members?.find((m) => m.name === "db")?.spec).toEqual({ state: "same" });
    });
  });
});

// ───────────────────────────── a service and the apps that use it ─────────────────────────────

/** A Meilisearch one-click service: one container with writable data (so it is switched), reached by the api over Coolify's shared network, which is not carried. */
const meili = (over: Partial<BoxService> = {}): BoxService => ({
  appId: "appmeili",
  itemRef: "service:s1:e8800uuid",
  name: "meili",
  hosts: [],
  project: "tugra_appmeili",
  compose: [{ service: "meilisearch", image: "getmeili/meilisearch:v1.11", named: [{ source: "meili_data", target: "/meili_data" }] }],
  composeVolumes: [{ key: "meili_data", dockerName: "tugra_appmeili_meili_data", external: false }],
  env: { SERVICE_PASSWORD_MEILISEARCH: "tugra-own-key", MEILI_ENV: "production" },
  members: [
    {
      service: "meilisearch",
      ctrId: H("d"),
      ctrName: "meilisearch-e8800uuid",
      image: "getmeili/meilisearch:v1.11",
      mounts: [{ type: "volume", source: "e8800uuid_meili_data", dest: "/meili_data", rw: true }],
      networks: [
        { name: "e8800uuid", aliases: ["meilisearch", "meilisearch-e8800uuid"] },
        { name: "coolify", aliases: ["meilisearch"] },
      ],
      run: { env: ["MEILI_MASTER_KEY=coolify-secret-key", "SERVICE_PASSWORD_MEILISEARCH=coolify-secret-key", "MEILI_ENV=development"] },
    },
  ],
  ...over,
});

const api: BoxApp = { appId: "appapi", itemRef: "app:s1:apiuuid", name: "api", host: "api.example.com", ctrId: H("a"), ctrName: "apiuuid-20261125T101010", image: "apiuuid:aaa111" };
const pg: BoxDb = { dbId: "dbpg", itemRef: "database:s1:pguuid", name: "pg", engine: "POSTGRES", ctrId: H("c"), ctrName: "pguuid", image: "postgres:16", dataMount: "/var/lib/postgresql/data", mounts: [{ type: "volume", source: "pguuid-data", dest: "/var/lib/postgresql/data", rw: true }], volumes: [] };
/** The api's environment: where it reaches Meilisearch (a short name that resolves only on Coolify's shared network). */
const apiEnv = (t: T, values: string[] = ["http://meilisearch:7700"]): void => void t.box.mentionsOf.set("appapi", values);
const apiState = (t: T): Record<string, unknown> => (itemsOf(t).find((i) => i.itemRef === "app:s1:apiuuid") ?? {}) as Record<string, unknown>;

describe("an app that talks to a service that is switched", () => {
  it("is switched with it, not tested next to Coolify's copy: the service is not there for Tugra's copy until the switch", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t);
    const p = await plan(t);
    expect(p.items.find((i) => i.name === "api")).toMatchObject({ afterSwitch: true, switchReason: "service" });
    await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraRunning.has("appapi")).toBe(false);
  });
  it("a service switched during the test for lack of memory takes the apps that talk to it along", async () => {
    const t = build({ services: [statelessRedis()], apps: [api] });
    t.box.mentionsOf.set("appapi", ["redis://cache-stluuid:6379"]);
    const MiB = 1024 ** 2;
    t.box.memory = { avail: 800 * MiB, total: 4096 * MiB, use: new Map([[H("7"), 300 * MiB], [H("9"), 300 * MiB], [api.ctrId, 10 * MiB]]) };
    const p = await plan(t);
    expect(p.items.find((i) => i.name === "api")?.switchReason).toBeUndefined(); // alongside at plan time
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items.find((i) => i.name === "status")).toMatchObject({ afterSwitch: true, switchReason: "memory" });
    expect(v.items.find((i) => i.name === "api")).toMatchObject({ afterSwitch: true, switchReason: "service" });
    expect(t.box.tugraRunning.has("appapi")).toBe(false);
  });

  it("an app that does not name the service stays tested alongside", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t, ["postgres://elsewhere:5432/x"]);
    const p = await plan(t);
    expect(p.items.find((i) => i.name === "api")).not.toHaveProperty("afterSwitch");
    await t.svc.test(ACTOR, p.id);
    expect(t.box.appNets.has("appapi")).toBe(false); // nothing touched on its record
    expect(apiState(t).networksPrior).toBeUndefined();
  });
  it("joins the network the service sits on through its own record before it starts, and the service's containers carry that network at the switch", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t);
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.appNets.get("appapi")).toEqual(["e8800uuid"]);
    expect(apiState(t).networksPrior).toEqual([]);
    t.box.events.length = 0;
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    // the api's container is made from a record that holds the service's network, and the service is on that same network under the names the api uses
    expect(t.box.appStartedNets.get("appapi")).toEqual(["e8800uuid"]);
    expect(t.box.tugraSvcRunning.get("appmeili")).toEqual(expect.arrayContaining([{ network: "e8800uuid", service: "meilisearch", aliases: ["meilisearch-e8800uuid"] }]));
    expect(at(t, "tugra-svc:start:appmeili")).toBeLessThan(at(t, "tugra-app:start:appapi"));
  });
  it("keeps what the app had: its own networks stay and come back at the give-back, not an empty list", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t);
    t.box.appNets.set("appapi", ["mine"]);
    const p = await swapOk(t);
    expect(t.box.appNets.get("appapi")).toEqual(["mine", "e8800uuid"]);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.appNets.get("appapi")).toEqual(["mine"]);
    expect(apiState(t).networksPrior).toBeUndefined();
  });
  it("is put back to what it had when the switch fails and everything is put back", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t);
    t.box.svcExits.add("appmeili:meilisearch");
    const v = await swapOk(t);
    expect(v).toMatchObject({ status: "FAILED", failureCode: "service_not_ready" });
    expect(t.box.appNets.get("appapi")).toEqual([]);
    expect(apiState(t).networksPrior).toBeUndefined();
  });
  it("a network write that fails leaves nothing to put back and the box judgement names the app", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t);
    t.box.appNetsRefused.add("appapi");
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(apiState(t).networksPrior).toBeUndefined();
    expect(tested.coolifySide?.blockers).toContainEqual({ name: "api", reason: "service_unreachable" });
  });
  it("a compose or swarm app, or one with its own --network, cannot take the network: the switch is refused by name and nothing is stopped", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t);
    t.box.appNetsUnsettable.add("appapi");
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(tested.coolifySide?.blockers).toEqual([{ name: "api", reason: "service_unreachable" }]);
    t.box.events.length = 0;
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_box_blocked", container: "api", reason: "service_unreachable" } });
    expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
    expect(t.box.ctrs.get(H("d"))!.running).toBe(true);
  });
  it("an app that runs alongside a service that runs alongside joins its network before its copy is made", async () => {
    const t = build({ services: [stateless()], apps: [api] });
    apiEnv(t, ["http://web-stluuid:80"]);
    const p = await plan(t);
    expect(p.items.find((i) => i.name === "api")).not.toHaveProperty("afterSwitch");
    await t.svc.test(ACTOR, p.id);
    expect(t.box.tugraRunning.has("appapi")).toBe(true);
    expect(t.box.appStartedNets.get("appapi")).toEqual(["stluuid"]);
    expect(at(t, "app-networks:appapi:stluuid")).toBeLessThan(at(t, "tugra-app:start:appapi"));
  });
  it("an environment that cannot be read counts as talking to the service", async () => {
    const t = build({ services: [meili()], apps: [api] });
    t.box.mentionsUnreadable.add("appapi");
    const p = await plan(t);
    expect(p.items.find((i) => i.name === "api")).toMatchObject({ afterSwitch: true });
    await t.svc.test(ACTOR, p.id);
    expect(t.box.appNets.get("appapi")).toEqual(["e8800uuid"]);
  });
  it("an app that talks to a service that stays under Coolify (left out of the move) is said to lose it, by name; one that does not, and a service that is simply not running, say nothing", async () => {
    const t = build({ services: [meili()], apps: [api] });
    apiEnv(t);
    t.box.failAppEnv.add("appmeili"); // the service cannot be carried: it stays under Coolify
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(tested.items.find((i) => i.name === "meili")).toMatchObject({ skipped: true });
    expect(tested.coolifySide?.warnings).toContainEqual({ name: "api", reason: "service_left_out" });
    const quiet = build({ services: [meili()], apps: [api] });
    apiEnv(quiet, ["postgres://elsewhere:5432/x"]);
    quiet.box.failAppEnv.add("appmeili");
    const q = await plan(quiet);
    expect((await quiet.svc.test(ACTOR, q.id)).coolifySide?.warnings.some((w) => w.reason === "service_left_out")).toBe(false);
    const down = build({ services: [meili()], apps: [api] });
    apiEnv(down);
    for (const m of down.box.services[0].members) down.box.ctrs.get(m.ctrId)!.running = false;
    const d = await plan(down);
    expect((await down.svc.test(ACTOR, d.id)).coolifySide?.warnings.some((w) => w.reason === "service_left_out")).toBe(false);
  });
});

describe("a service starts with the keys Coolify's containers run with", () => {
  const sealed = (t: T): string => JSON.stringify([[...t.rows.values()], t.audit.log.mock.calls, t.box.events]);
  it("a key the record has with another value is set to Coolify's value before anything is stopped, by name only", async () => {
    const t = build({ services: [meili()] });
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(t.box.appEnv.get("appmeili")).toEqual({ SERVICE_PASSWORD_MEILISEARCH: "coolify-secret-key", MEILI_ENV: "production" }); // the key carried, a plain setting left alone
    expect(tested.items[0]).toMatchObject({ envCarried: ["SERVICE_PASSWORD_MEILISEARCH"] });
    expect(t.box.events).toContain("app-env:appmeili:SERVICE_PASSWORD_MEILISEARCH");
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "coolify.takeover.env_carried", meta: { app: "meili", keys: ["SERVICE_PASSWORD_MEILISEARCH"] } }));
    expect(sealed(t)).not.toContain("coolify-secret-key");
    expect(sealed(t)).not.toContain("tugra-own-key");
    expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop"))).toBe(false);
  });
  it("a record that already holds Coolify's key writes nothing", async () => {
    const t = build({ services: [meili({ env: { SERVICE_PASSWORD_MEILISEARCH: "coolify-secret-key" } })] });
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(t.box.events.some((e) => e.startsWith("app-env:"))).toBe(false);
    expect(tested.items[0].envCarried).toBeUndefined();
    expect(tested.items[0].skipped).toBeUndefined();
  });
  it("a key that cannot be carried keeps the service out at the test, with its reason and the variable named, never a value", async () => {
    const t = build({ services: [meili()] });
    t.box.failAppEnv.add("appmeili");
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(tested.items[0]).toMatchObject({ skipped: true, issues: ["service_env_differs"], spec: { state: "differs", flags: ["env:SERVICE_PASSWORD_MEILISEARCH"] } });
    expect(sealed(t)).not.toContain("coolify-secret-key");
    expect(t.box.tugraSvcRunning.size).toBe(0);
  });
  it("two containers that hold different values for one key cannot both be matched by one record: refused by name", async () => {
    const two = meili({
      compose: [
        { service: "meilisearch", image: "getmeili/meilisearch:v1.11", named: [{ source: "meili_data", target: "/meili_data" }] },
        { service: "worker", image: "getmeili/meilisearch:v1.11" },
      ],
      members: [
        meili().members[0],
        { service: "worker", ctrId: H("e"), ctrName: "worker-e8800uuid", image: "getmeili/meilisearch:v1.11", networks: [{ name: "e8800uuid", aliases: ["worker"] }], run: { env: ["SERVICE_PASSWORD_MEILISEARCH=another-key"] } },
      ],
    });
    const t = build({ services: [two] });
    const p = await plan(t);
    const tested = await t.svc.test(ACTOR, p.id);
    expect(tested.items[0]).toMatchObject({ skipped: true, issues: ["service_env_differs"], spec: { flags: ["env:SERVICE_PASSWORD_MEILISEARCH"] } });
    expect(t.box.appEnv.has("appmeili")).toBe(false);
  });
  it("a key that changed in Coolify between the test and the switch is read again at the switch: refused, by name, before anything is stopped", async () => {
    const t = build({ services: [meili({ env: { SERVICE_PASSWORD_MEILISEARCH: "coolify-secret-key" } })] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    // Coolify's container now runs another key (a redeploy with a new password) and the record cannot take it
    t.box.services[0].members[0].run = { env: ["SERVICE_PASSWORD_MEILISEARCH=rotated-key"] };
    t.box.failAppEnv.add("appmeili");
    t.box.events.length = 0;
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_service_env", service: "meili", flags: "env:SERVICE_PASSWORD_MEILISEARCH" } });
    expect(JSON.stringify(t.box.events)).not.toContain("rotated-key");
    expect(t.box.events.some((e) => e.startsWith("coolify-ctr:stop") || e.startsWith("tugra-svc:start"))).toBe(false);
    expect(t.box.ctrs.get(H("d"))!.running).toBe(true);
  });
  it("the same change that the record can take is carried at the switch, and the switch goes on", async () => {
    const t = build({ services: [meili({ env: { SERVICE_PASSWORD_MEILISEARCH: "coolify-secret-key" } })] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.services[0].members[0].run = { env: ["SERVICE_PASSWORD_MEILISEARCH=rotated-key"] };
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(t.box.appEnv.get("appmeili")).toEqual({ SERVICE_PASSWORD_MEILISEARCH: "rotated-key" });
  });
  it("a service left out for its keys is looked at again by the next test once the cause is fixed, with nothing of the first attempt kept", async () => {
    const t = build({ services: [meili()] });
    t.box.failAppEnv.add("appmeili");
    const p = await plan(t);
    expect((await t.svc.test(ACTOR, p.id)).items[0]).toMatchObject({ skipped: true, issues: ["service_env_differs"], spec: { state: "differs" } });
    t.box.failAppEnv.delete("appmeili");
    const again = await t.svc.test(ACTOR, p.id);
    expect(again.items[0].skipped).toBeUndefined();
    expect(again.items[0].issues).toBeUndefined();
    expect(again.items[0].spec).toBeUndefined();
    expect(again.items[0]).toMatchObject({ envCarried: ["SERVICE_PASSWORD_MEILISEARCH"] });
    // and an unreadable one the same
    const u = build({ services: [meili()] });
    u.box.appEnvUnreadable.add("appmeili");
    const q = await plan(u);
    expect((await u.svc.test(ACTOR, q.id)).items[0]).toMatchObject({ skipped: true, issues: ["service_env_unreadable"] });
    u.box.appEnvUnreadable.delete("appmeili");
    expect((await u.svc.test(ACTOR, q.id)).items[0].skipped).toBeUndefined();
  });
  it("a refusal at the switch that the owner fixed leaves no stale mark on the service: the next switch goes through and the view carries none", async () => {
    const t = build({ services: [meili({ env: { SERVICE_PASSWORD_MEILISEARCH: "coolify-secret-key" } })] });
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    t.box.services[0].members[0].run = { env: ["SERVICE_PASSWORD_MEILISEARCH=rotated-key"] };
    t.box.failAppEnv.add("appmeili");
    await expect(t.svc.swap(ACTOR, p.id, { confirm: "edge-box" })).rejects.toMatchObject({ response: { code: "takeover_service_env" } });
    expect(itemsOf(t)[0]).toMatchObject({ spec: { state: "differs" } });
    t.box.failAppEnv.delete("appmeili");
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(v.items[0].spec).toBeUndefined();
  });
});

describe("give back starts Coolify's containers in the order they need each other", () => {
  it("databases first, then services, then the apps, each stage running (healthy where it has a check) before the next starts", async () => {
    const t = build({ services: [meili()], apps: [api], dbs: [pg] });
    apiEnv(t, ["postgres://pguuid:5432/app", "http://meilisearch:7700"]);
    const p = await swapOk(t);
    t.box.events.length = 0;
    // the database is still opening for a few polls after docker started it, then the service
    t.box.coolifyBoot.set("pguuid", 2);
    t.box.coolifyBoot.set("meilisearch-e8800uuid", 1);
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    const order = ["coolify-ctr:start:pguuid", "coolify-ctr:up:pguuid", "coolify-ctr:start:meilisearch-e8800uuid", "coolify-ctr:up:meilisearch-e8800uuid", "coolify-ctr:start:apiuuid-20261125T101010"].map((e) => at(t, e));
    expect(order.every((n) => n > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(t.box.ctrs.get(H("a"))!.running).toBe(true);
  });
  it("a container that exits ends the wait at once: the apps still start, the give-back is not held by a database that will not come up", async () => {
    const t = build({ services: [meili()], apps: [api], dbs: [pg] });
    apiEnv(t, ["postgres://pguuid:5432/app", "http://meilisearch:7700"]);
    const p = await swapOk(t);
    const orig = t.box.exec.bind(t.box);
    t.box.exec = async (s: string, script: string, ...rest: never[]) => {
      const r = await orig(s, script, ...rest);
      // the database exits as soon as docker started it
      return script.includes("TUGRA_IP_APP_END") ? { ...r, output: r.output.replace("|running|", "|exited|") } : r;
    };
    const before = t.box.sleeps;
    const v = await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("GIVEN_BACK");
    expect(t.box.ctrs.get(H("a"))!.running).toBe(true);
    // the first look found it gone and the wait ended there: it did not poll on until its bound
    expect(t.box.sleeps - before).toBeLessThan(6);
  });
});

describe("the images of a service's containers are pinned", () => {
  const GHOST = `sha256:${"1".repeat(64)}`;
  const PG = `sha256:${"2".repeat(64)}`;
  const withIds = (): BoxService => {
    const s = blog();
    s.members[0].imageId = GHOST;
    s.members[1].imageId = PG;
    return s;
  };

  it("each distinct image a member runs is pinned at the test, checked at the switch, kept, and removed on give-back", async () => {
    const t = build({ services: [withIds()] });
    for (const [ref, id] of [["ghost:5", GHOST], ["postgres:16", PG]]) t.box.imageIds.set(ref, id);
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect([...t.box.imagePins].sort()).toEqual([GHOST, PG]);
    const v = await t.svc.swap(ACTOR, p.id, { confirm: "edge-box" });
    expect(v.status).toBe("SWAPPED");
    expect(v.coolifySide?.imagesPinned).toBe(2);
    expect(t.box.scripts.some((x) => x.includes(`check '${GHOST}'`) && x.includes(`check '${PG}'`))).toBe(true);
    expect(t.box.imagePins.size).toBe(2);
    await t.svc.giveBack(ACTOR, p.id, { confirm: "edge-box" });
    expect(t.box.imagePins.size).toBe(0);
  });

  it("a service whose image cannot be pinned is left out with its reason", async () => {
    const t = build({ services: [withIds()] });
    for (const [ref, id] of [["ghost:5", GHOST], ["postgres:16", PG]]) t.box.imageIds.set(ref, id);
    t.box.failImagePins = true;
    const p = await plan(t);
    const v = await t.svc.test(ACTOR, p.id);
    expect(v.items[0]).toMatchObject({ skipped: true, issues: ["image_pin_failed"] });
  });
});

describe("the domains Coolify's proxy routes to a service (its labels; the service's own row can be empty)", () => {
  /** A MinIO-like service: one container on a host folder, its API and console on two hosts and two ports, routed only by its labels. */
  const s3 = (over: Partial<BoxService> = {}): BoxService => {
    const s = stateless();
    return {
      ...s,
      hosts: [],
      compose: [{ service: "web", image: "nginx:1.27" }],
      members: [
        {
          ...s.members[0],
          routeLabels: {
            routers: {
              "http-0-stluuid-web": { rule: "Host(`s3-console.example.com`) && PathPrefix(`/`)" },
              "https-0-stluuid-web": { rule: "Host(`s3-console.example.com`) && PathPrefix(`/`)", service: "https-0-stluuid-web" },
              "http-1-stluuid-web": { rule: "Host(`s3.example.com`) && PathPrefix(`/`)", service: "http-1-stluuid-web" },
              "https-1-stluuid-web": { rule: "Host(`s3.example.com`) && PathPrefix(`/`)", service: "https-1-stluuid-web" },
            },
            ports: { "http-0-stluuid-web": "9001", "https-0-stluuid-web": "9001", "http-1-stluuid-web": "9000", "https-1-stluuid-web": "9000" },
          },
        },
      ],
      ...over,
    };
  };
  it("plans the hosts the labels route (each on its own port) and checks them; the record gets them at the test, before the switch", async () => {
    const t = build({ services: [s3()] });
    const p = await plan(t);
    expect(itemsOf(t)[0]).toMatchObject({ state: "planned", routesWanted: [
      { service: "web", hostname: "s3-console.example.com", port: 9001 },
      { service: "web", hostname: "s3.example.com", port: 9000 },
    ] });
    expect((itemsOf(t)[0].domains as Array<{ host: string }>).map((d) => d.host).sort()).toEqual(["s3-console.example.com", "s3.example.com"]);
    await t.svc.test(ACTOR, p.id);
    expect(t.box.svcDomains.get("appstl")).toEqual([
      { service: "web", hostname: "s3-console.example.com", port: 9001 },
      { service: "web", hostname: "s3.example.com", port: 9000 },
    ]);
    expect(itemsOf(t)[0]).toMatchObject({ routesBefore: [] });
  });
  it("a record that already routes the same hosts the same way changes nothing", async () => {
    const t = build({ services: [s3({ serviceDomains: [{ service: "web", hostname: "s3.example.com", port: 9000 }, { service: "web", hostname: "s3-console.example.com", port: 9001 }] })] });
    await plan(t);
    expect(itemsOf(t)[0].routesWanted).toBeUndefined();
    expect(itemsOf(t)[0].state).toBe("planned");
  });
  it("a record that routes a host to another port keeps the service out (never served differently)", async () => {
    const t = build({ services: [s3({ serviceDomains: [{ service: "web", hostname: "s3.example.com", port: 9001 }] })] });
    await plan(t);
    expect(itemsOf(t)[0]).toMatchObject({ state: "skipped", issues: ["service_route_differs"] });
  });
  it("a route Tugra cannot say the same way (a path) keeps the service out", async () => {
    const s = s3();
    s.members[0].routeLabels = { routers: { r: { rule: "Host(`s3.example.com`) && PathPrefix(`/api`)" } }, ports: { r: "9000" } };
    const t = build({ services: [s] });
    await plan(t);
    expect(itemsOf(t)[0]).toMatchObject({ state: "skipped", issues: ["service_route_unsupported"] });
  });
  it("a refused write keeps the service out at the test, and a give-back puts the record's domains back", async () => {
    const t = build({ services: [s3()] });
    t.box.failServiceDomains = true;
    const p = await plan(t);
    await t.svc.test(ACTOR, p.id);
    expect(itemsOf(t)[0]).toMatchObject({ state: "skipped", issues: ["service_route_refused"] });
    const t2 = build({ services: [s3({ serviceDomains: [{ service: "web", hostname: "old.example.com", port: 80 }] })] });
    const p2 = await plan(t2);
    await t2.svc.test(ACTOR, p2.id);
    expect(t2.box.svcDomains.get("appstl")?.map((d) => d.hostname).sort()).toEqual(["old.example.com", "s3-console.example.com", "s3.example.com"]);
    await t2.svc.giveBack(ACTOR, p2.id, { confirm: "edge-box" });
    expect(t2.box.svcDomains.get("appstl")).toEqual([{ service: "web", hostname: "old.example.com", port: 80 }]);
  });
});
