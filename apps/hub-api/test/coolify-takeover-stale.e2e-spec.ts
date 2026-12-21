import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { AuditService } from "../src/audit/audit.service";
import { TeamAccessService } from "../src/common/team-access.service";
import { InFlightService } from "../src/in-flight/in-flight.service";
import { CoolifyInPlaceService } from "../src/coolify-inplace/coolify-inplace.service";
import { PlanSchema } from "../src/coolify-inplace/dto";
import { Box, H, type BoxApp } from "../src/coolify-inplace/inplace-box";

/**
 * A Coolify takeover that reached SWAPPED and stayed there once Coolify was removed from the box, against the real hub and a real Postgres: the
 * takeover holds its server (an agent update is refused with 409 `migration-active`) while Coolify's side may still take the ports back, and
 * stops holding it once the box proves Coolify's proxy gone while Tugra's holds :80/:443. The box is the in-memory fake the takeover's own specs
 * use (every command the service sends is answered the way a real box answers it); the takeover rows, the in-flight read, the agent-update
 * guard and the timer entry point are the real ones.
 */
describe("a stale SWAPPED takeover and the server it holds (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tag = `stale-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const email = `${tag}@tugra.test`;
  const password = "supersecret123";
  let token = "";
  let userId = "";
  let teamId = "";
  let serverId = "";
  let inplace: CoolifyInPlaceService;
  const box = new Box();
  const web: BoxApp = { appId: "appweb", itemRef: "app:s1:webuuid", name: "web", host: "web.example.com", ctrId: H("a"), ctrName: "webuuid-20261125T101010", image: "webuuid:aaa111" };
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const updateAgent = () => request(app.getHttpServer()).post(`/servers/${serverId}/agent-update`).set(auth()).send({});

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.listen(0);
    const reg = await request(app.getHttpServer()).post("/auth/register").send({ email, password, name: "T" }).expect(201);
    token = reg.body.tokens.accessToken;
    userId = reg.body.user.id;
    teamId = (await prisma.membership.findFirst({ where: { userId } }))!.teamId;
    const created = (await request(app.getHttpServer()).post("/servers").set(auth()).send({ name: `${tag}-srv`, teamId }).expect(201)).body.server;
    serverId = created.id;
    box.serverId = serverId;
    box.teamId = teamId;
    box.serverName = created.name;
    box.add(web);
    inplace = new CoolifyInPlaceService(prisma, app.get(TeamAccessService), app.get(AuditService), box);
  });

  afterAll(async () => {
    await prisma.coolifyTakeover.deleteMany({ where: { teamId } }).catch(() => undefined);
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("holds the server while Coolify's proxy still exists; once the box proves it gone and Tugra serves, the server can be updated, and the takeover ends VERIFIED when its checks pass", async () => {
    // a takeover swapped for real (the service's own plan, test and swap against the box), kept SWAPPED by a certificate that does not come
    box.leWorks = false;
    const planned = await inplace.plan(userId, PlanSchema.parse({ serverId, opId: "op1", rebuild: [] }));
    await inplace.test(userId, planned.id);
    const swapped = await inplace.swap(userId, planned.id, { confirm: box.serverName });
    expect(swapped.status).toBe("SWAPPED");
    expect((await prisma.coolifyTakeover.findUnique({ where: { id: swapped.id } }))!.status).toBe("SWAPPED");

    // held: an update of the agent is refused, and the takeover is what holds it
    const held = await updateAgent();
    expect(held.status).toBe(409);
    expect(held.body.code).toBe("migration-active");
    expect(held.body.inFlight.map((i: { kind: string }) => i.kind)).toEqual(["takeover"]);

    // the timer while Coolify's proxy is only stopped (a give-back could still start it): nothing changes
    await inplace.sweepFallbacks();
    expect((await updateAgent()).status).toBe(409);
    expect((await prisma.coolifyTakeover.findUnique({ where: { id: swapped.id } }))!.status).toBe("SWAPPED");

    // Coolify is removed from the box: the proxy container is gone, Tugra's proxy keeps serving
    box.coolifyProxyGone = true;
    await inplace.sweepFallbacks();
    const row = (await prisma.coolifyTakeover.findUnique({ where: { id: swapped.id } }))!;
    expect(row.status).toBe("SWAPPED");
    expect((row.coolifySide as { source?: { goneSince?: string } }).source?.goneSince).toEqual(expect.any(String));
    expect(await app.get(InFlightService).listForServers([serverId])).toEqual([]);
    const after = await updateAgent();
    expect(after.status).not.toBe(409);
    expect(after.body.code).not.toBe("migration-active");

    // its checks go on by themselves and conclude through the normal path
    box.leWorks = true;
    await inplace.sweepFallbacks();
    const done = (await prisma.coolifyTakeover.findUnique({ where: { id: swapped.id } }))!;
    expect(done.status).toBe("VERIFIED");
    expect(done.failureCode).toBeNull();
  });

  it("a box that cannot be read holds the update for a day; unreadable for long, the owner sees source_unreadable on the row; a day later the hold lifts", async () => {
    await prisma.coolifyTakeover.deleteMany({ where: { teamId } });
    const b = new Box();
    // the box's clock is the hub's: the hold compares the row's `unreadSince` with the real time
    b.clock = new Date();
    b.serverId = serverId;
    b.teamId = teamId;
    b.serverName = box.serverName;
    b.add({ ...web, appId: "appweb2", itemRef: "app:s1:web2uuid", name: "web2", host: "web2.example.com", ctrId: H("c"), ctrName: "web2uuid-20261125T101010", image: "web2uuid:aaa111" });
    b.leWorks = false;
    const svc = new CoolifyInPlaceService(prisma, app.get(TeamAccessService), app.get(AuditService), b);
    const p = await svc.plan(userId, PlanSchema.parse({ serverId, opId: "op1", rebuild: [] }));
    await svc.test(userId, p.id);
    expect((await svc.swap(userId, p.id, { confirm: b.serverName })).status).toBe("SWAPPED");
    b.coolifyProxyGone = true;
    const exec = b.exec.bind(b);
    b.exec = async (s: string, c: string, ...rest: never[]) => (c.includes("TUGRA_SWAP_STATUS_END") || c.includes("TUGRA_SWAP_END") ? { exitCode: 0, output: "garbage" } : exec(s, c, ...rest));
    await svc.sweepFallbacks();
    b.clock = new Date(b.clock.getTime() + 31 * 60_000);
    await svc.sweepFallbacks();
    const row = (await prisma.coolifyTakeover.findUnique({ where: { id: p.id } }))!;
    expect(row.status).toBe("SWAPPED");
    expect(row.failureCode).toBe("source_unreadable");
    expect((row.coolifySide as { source?: { goneSince?: string } }).source?.goneSince).toBeUndefined();
    const held = await updateAgent();
    expect(held.status).toBe(409);
    expect(held.body.code).toBe("migration-active");
    // unreadable for more than a day: nothing can be handed over on that box, so the hold lifts (21 Dec 2026)
    const side = row.coolifySide as { source?: { unreadSince?: string } };
    await prisma.coolifyTakeover.update({ where: { id: p.id }, data: { coolifySide: { ...(row.coolifySide as object), source: { ...side.source, unreadSince: new Date(Date.now() - 25 * 3600_000).toISOString() } } } });
    const lifted = await updateAgent();
    expect(lifted.status).not.toBe(409);
  });
});
