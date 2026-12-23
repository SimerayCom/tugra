import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { AuditService } from "../src/audit/audit.service";
import { PrismaService } from "../src/prisma/prisma.service";

/** Two customers on one hub, and one person who works for both. Neither may read what happens at the other. */
describe("audit log across customers (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let audit: AuditService;
  const saved = process.env.TUGRA_EDITION;
  const run = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
  const who = (n: string) => `aud-${n}-${run}@tugra.test`;
  type U = { id: string; token: string; teamId: string };
  let ann: U; // owns customer A
  let bob: U; // owns customer B
  let kim: U; // admin at both
  const teams: string[] = [];

  const signUp = async (n: string): Promise<U> => {
    const r = await request(app.getHttpServer()).post("/auth/register").send({ email: who(n), password: "supersecret123", name: n }).expect(201);
    const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
    teams.push(m.teamId);
    return { id: r.body.user.id, token: r.body.tokens.accessToken, teamId: m.teamId };
  };
  const get = async (u: U, path: string) => (await request(app.getHttpServer()).get(path).set("Authorization", `Bearer ${u.token}`).expect(200)).body.entries as { action: string; target: string }[];
  const server = (teamId: string) => prisma.server.create({ data: { name: "s", teamId, enrollToken: `t-${run}-${Math.random()}` } });

  beforeAll(async () => {
    process.env.TUGRA_EDITION = "cloud";
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    prisma = app.get(PrismaService);
    audit = app.get(AuditService);
    await app.init();
    ann = await signUp("ann");
    bob = await signUp("bob");
    kim = await signUp("kim");
    await prisma.membership.createMany({ data: [ann, bob].map((o) => ({ userId: kim.id, teamId: o.teamId, role: "ADMIN" as const })) });
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.TUGRA_EDITION;
    else process.env.TUGRA_EDITION = saved;
    await prisma.auditLog.deleteMany({ where: { actor: { in: [ann?.id, bob?.id, kim?.id].filter(Boolean) as string[] } } });
    await prisma.team.deleteMany({ where: { id: { in: teams } } });
    await prisma.user.deleteMany({ where: { email: { contains: run } } });
    await app.close();
  });
  beforeEach(() => void (process.env.TUGRA_EDITION = "cloud"));

  it("keeps a server's history with the customer it happened at when the server changes hands", async () => {
    const s = await server(ann.teamId);
    await audit.log({ actor: ann.id, action: "server.command", target: s.id, meta: { cmd: "customer A only" } });
    await prisma.server.update({ where: { id: s.id }, data: { teamId: bob.teamId } });
    await audit.log({ actor: kim.id, action: "server.reboot", target: s.id });

    expect((await audit.listForTarget(s.id)).entries.map((e) => e.action)).toEqual(["server.reboot"]);
    const b = await audit.list(bob.id, bob.teamId);
    expect(b.entries.map((e) => e.action)).toEqual(expect.arrayContaining(["server.reboot"]));
    expect(b.entries.map((e) => e.action)).not.toContain("server.command");
    const a = await audit.list(ann.id, ann.teamId);
    expect(a.entries.filter((e) => e.target === s.id).map((e) => e.action)).toEqual(["server.command"]);
  });

  it("does not show a customer what kim did at the other one before the server moved", async () => {
    const s = await server(ann.teamId);
    await audit.log({ actor: kim.id, action: "server.exec", target: s.id });
    await prisma.server.update({ where: { id: s.id }, data: { teamId: bob.teamId } });
    expect((await audit.list(bob.id, bob.teamId)).entries.filter((e) => e.target === s.id)).toEqual([]);
    expect((await audit.exportEntries(bob.id, bob.teamId)).entries.filter((e) => e.target === s.id)).toEqual([]);
    expect((await audit.list(ann.id, ann.teamId)).entries.filter((e) => e.target === s.id)).toHaveLength(1);
  });

  it("still shows a customer the entry about a resource that no longer exists", async () => {
    const made = await request(app.getHttpServer()).post("/projects").set("Authorization", `Bearer ${ann.token}`).send({ teamId: ann.teamId, name: "gone" }).expect(201);
    await request(app.getHttpServer()).delete(`/projects/${made.body.id}`).set("Authorization", `Bearer ${ann.token}`).expect(200);
    const rows = await prisma.auditLog.findMany({ where: { target: made.body.id }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => [r.action, (r as { teamId?: string | null }).teamId])).toEqual([["project.create", ann.teamId], ["project.remove", ann.teamId]]);
    await prisma.membership.updateMany({ where: { teamId: ann.teamId, userId: kim.id }, data: { role: "OWNER" } });
    expect((await audit.list(kim.id, ann.teamId)).entries.filter((e) => e.target === made.body.id)).toHaveLength(2);
    expect((await audit.list(kim.id, bob.teamId)).entries.filter((e) => e.target === made.body.id)).toEqual([]);
  });

  it("shows the only person in a team what the system did there", async () => {
    const s = await server(kim.teamId);
    await audit.log({ actor: "system", action: "server.auto", target: s.id });
    expect((await audit.list(kim.id, kim.teamId)).entries.map((e) => e.action)).toContain("server.auto");
    expect((await audit.list(ann.id, kim.teamId)).entries.map((e) => e.action)).not.toContain("server.auto");
  });

  it("answers over HTTP with the same boundary", async () => {
    const s = await server(ann.teamId);
    await audit.log({ actor: ann.id, action: "server.secret-step", target: s.id });
    expect((await get(ann, `/servers/${s.id}/audit`)).map((e) => e.action)).toContain("server.secret-step");
    await prisma.server.update({ where: { id: s.id }, data: { teamId: bob.teamId } });
    expect(await get(bob, `/servers/${s.id}/audit`)).toEqual([]);
    expect((await get(bob, `/audit?teamId=${bob.teamId}`)).filter((e) => e.target === s.id)).toEqual([]);
    await request(app.getHttpServer()).get(`/servers/${(await server(bob.teamId)).id}/audit`).set("Authorization", `Bearer ${ann.token}`).expect(403);
  });

  it("writes the entry even when its customer cannot be worked out, and shows it to no other customer", async () => {
    await audit.log({ actor: kim.id, action: "odd.action", target: "no-such-thing" });
    expect(await prisma.auditLog.count({ where: { actor: kim.id, action: "odd.action" } })).toBe(1);
    expect((await audit.list(bob.id, bob.teamId)).entries.map((e) => e.action)).not.toContain("odd.action");
    expect((await audit.listForTarget("no-such-thing")).entries).toEqual([]);
  });

  it("keeps the whole history with the server on a self-hosted hub", async () => {
    process.env.TUGRA_EDITION = "community";
    const s = await server(ann.teamId);
    await audit.log({ actor: ann.id, action: "server.before", target: s.id });
    await prisma.server.update({ where: { id: s.id }, data: { teamId: bob.teamId } });
    await audit.log({ actor: kim.id, action: "server.after", target: s.id });
    expect((await audit.listForTarget(s.id)).entries.map((e) => e.action)).toEqual(["server.after", "server.before"]);
  });
});
