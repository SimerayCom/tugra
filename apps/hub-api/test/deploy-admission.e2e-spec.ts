import { ConflictException, INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import type { Application, Deployment } from "@prisma/client";
import { AppModule } from "../src/app.module";
import { ApplicationsService } from "../src/applications/applications.service";
import { DeployRecoveryService } from "../src/applications/deploy-recovery.service";
import { PrismaService } from "../src/prisma/prisma.service";

/**
 * The deploy queue's admission and the recovery settle against the real database (the unit specs mock Prisma, so a race
 * between two transactions can only be seen here):
 *  - two concurrent webhook pushes leave exactly one queued push (neither cancels the other's fresh row);
 *  - with nine queued deploys two concurrent submits admit one and refuse one (the queue never holds more than ten);
 *  - a superseding push replaces queued pushes inside the cap instead of being refused at ten;
 *  - concurrent submits with one Idempotency-Key still enqueue one row;
 *  - a submit that ends up claiming an OLDER queued row starts that row;
 *  - a recovery sweep that judged a row interrupted does not fail it after an adopter claimed it in between.
 * The barriers below only hold the ROOT client's calls (the paths that ran outside a transaction before the fix), so they
 * force the losing interleaving on the old code and are simply not reached by the locked admission.
 */
describe("deploy admission and recovery settle (e2e)", () => {
  let nest: INestApplication;
  let prisma: PrismaService;
  let svc: ApplicationsService;
  let recovery: DeployRecoveryService;
  const tag = `admit-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let teamId = "";
  let serverId = "";
  let envId = "";
  let n = 0;

  // Hold every caller of `fn` until `parties` callers arrived (or a short timeout passes, so a path that never reaches it can not hang).
  function barrier(parties: number, timeoutMs = 1500) {
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const timer = setTimeout(() => open(), timeoutMs);
    return async () => {
      arrived += 1;
      if (arrived >= parties) {
        clearTimeout(timer);
        open();
      }
      await gate;
    };
  }

  async function newApp(): Promise<Application> {
    n += 1;
    return prisma.application.create({ data: { name: `${tag}-app${n}`, teamId, serverId, environmentId: envId, env: [], volumes: [] } });
  }

  // A deploy already RUNNING on the app keeps every new row QUEUED (claimNext claims nothing), as in the field.
  const busy = (appId: string) => prisma.deployment.create({ data: { appId, status: "RUNNING", ownerId: "another-process", phase: "CLAIMED", startedAt: new Date() } });
  const queued = (appId: string, trigger: string, at: Date) => prisma.deployment.create({ data: { appId, status: "QUEUED", trigger, requestedBy: trigger === "webhook" ? "webhook" : "u-old", createdAt: at } });
  const submit = (app: Application, actor: string, key: string | null = null): Promise<Deployment | null> =>
    (svc as unknown as { submitDeploy: (a: Application, actor: string, noCache: boolean, key: string | null) => Promise<Deployment | null> }).submitDeploy(app, actor, false, key);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    nest = moduleRef.createNestApplication();
    await nest.init();
    prisma = nest.get(PrismaService);
    svc = nest.get(ApplicationsService);
    recovery = nest.get(DeployRecoveryService);
    const team = await prisma.team.create({ data: { name: tag } });
    teamId = team.id;
    serverId = (await prisma.server.create({ data: { name: `${tag}-srv`, teamId, enrollToken: tag } })).id;
    const project = await prisma.project.create({ data: { name: `${tag}-p`, teamId } });
    envId = (await prisma.environment.create({ data: { name: "production", projectId: project.id } })).id;
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    if (teamId) await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await nest.close();
  });

  it("B7: two pushes at once leave exactly one queued push; the older push and the manual deploy are handled as before", async () => {
    const app = await newApp();
    await busy(app.id);
    const manual = await queued(app.id, "manual", new Date(Date.now() - 60_000));
    const olderPush = await queued(app.id, "webhook", new Date(Date.now() - 30_000));
    const wait = barrier(2);
    const create = prisma.deployment.create.bind(prisma.deployment);
    jest.spyOn(prisma.deployment, "create").mockImplementation((async (args: Parameters<typeof create>[0]) => {
      const row = await create(args);
      await wait(); // both pushes have inserted before either one supersedes
      return row;
    }) as never);
    const [a, b] = await Promise.all([svc.deployFromWebhook(app.id), svc.deployFromWebhook(app.id)]);
    expect(a?.id).toBeTruthy();
    expect(b?.id).toBeTruthy();
    const rows = await prisma.deployment.findMany({ where: { appId: app.id, status: { not: "RUNNING" } } });
    const pushes = rows.filter((r) => r.trigger === "webhook");
    expect(pushes.filter((r) => r.status === "QUEUED")).toHaveLength(1);
    expect(pushes.filter((r) => r.status === "CANCELLED")).toHaveLength(2);
    expect(rows.find((r) => r.id === olderPush.id)?.status).toBe("CANCELLED");
    expect(rows.find((r) => r.id === manual.id)?.status).toBe("QUEUED");
  });

  it("B8: nine queued deploys and two concurrent submits → one admitted, one refused, ten queued", async () => {
    const app = await newApp();
    await busy(app.id);
    for (let i = 0; i < 9; i++) await queued(app.id, "manual", new Date(Date.now() - 60_000 + i));
    const wait = barrier(2);
    const count = prisma.deployment.count.bind(prisma.deployment);
    jest.spyOn(prisma.deployment, "count").mockImplementation((async (args: Parameters<typeof count>[0]) => {
      const c = await count(args);
      await wait(); // both submits have counted nine before either one inserts
      return c;
    }) as never);
    const results = await Promise.allSettled([submit(app, "u-a"), submit(app, "u-b")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(ConflictException);
    expect(await prisma.deployment.count({ where: { appId: app.id, status: "QUEUED" } })).toBe(10);
  });

  it("J08: at ten queued deploys a push that supersedes the queued pushes is admitted; a manual deploy is still refused", async () => {
    const app = await newApp();
    await busy(app.id);
    for (let i = 0; i < 9; i++) await queued(app.id, "manual", new Date(Date.now() - 60_000 + i));
    const olderPush = await queued(app.id, "webhook", new Date(Date.now() - 1_000));
    const pushed = await svc.deployFromWebhook(app.id);
    expect(pushed?.status).toBe("QUEUED");
    expect((await prisma.deployment.findUnique({ where: { id: olderPush.id } }))?.status).toBe("CANCELLED");
    expect(await prisma.deployment.count({ where: { appId: app.id, status: "QUEUED" } })).toBe(10);
    await expect(submit(app, "u-c")).rejects.toBeInstanceOf(ConflictException);
    expect(await prisma.deployment.count({ where: { appId: app.id, status: "QUEUED" } })).toBe(10);
  });

  it("B6: four concurrent submits with one Idempotency-Key enqueue one row and all answer with it", async () => {
    const app = await newApp();
    await busy(app.id);
    const out = await Promise.all([1, 2, 3, 4].map(() => submit(app, "u-k", "same-key")));
    const ids = new Set(out.map((d) => d?.id));
    expect(ids.size).toBe(1);
    expect(await prisma.deployment.count({ where: { appId: app.id, idempotencyKey: "same-key" } })).toBe(1);
  });

  it("J11: a submit whose claim lands on an older queued row starts that row (once, with its own actor) and reports its own queued row", async () => {
    const app = await newApp();
    const older = await prisma.deployment.create({ data: { appId: app.id, status: "QUEUED", trigger: "manual", requestedBy: "u-first", noCache: true, createdAt: new Date(Date.now() - 60_000) } });
    const run = jest.spyOn(svc as unknown as { executeDeploy: (...a: unknown[]) => Promise<unknown> }, "executeDeploy").mockResolvedValue(null);
    const mine = await submit(app, "u-second");
    expect(mine?.status).toBe("QUEUED");
    expect(mine?.id).not.toBe(older.id);
    expect((await prisma.deployment.findUnique({ where: { id: older.id } }))?.status).toBe("RUNNING");
    expect(run).toHaveBeenCalledTimes(1);
    const [dep, freshApp, actor, noCache] = run.mock.calls[0] as [Deployment, Application, string, boolean];
    expect(dep.id).toBe(older.id);
    expect(freshApp.id).toBe(app.id);
    expect(actor).toBe("u-first");
    expect(noCache).toBe(true);
  });

  it("A4: a sweep that read a released row past its deadline does not fail it after an adopter claimed it in between", async () => {
    const app = await newApp();
    const stamp = new Date(Date.now() - 120_000);
    const row = await prisma.deployment.create({
      data: { appId: app.id, status: "RUNNING", ownerId: null, phase: "RECOVERING", agentReqId: `req-${tag}`, agentServerId: serverId, heartbeatAt: stamp, startedAt: stamp, deadlineAt: new Date(Date.now() - 1_000) },
    });
    const settle = svc.settleInterrupted.bind(svc);
    jest.spyOn(svc, "settleInterrupted").mockImplementationOnce(async (...args: Parameters<ApplicationsService["settleInterrupted"]>) => {
      // the agent came back between the sweep's read and its write: another adopter claimed the row (owner, phase, lease stamp)
      await prisma.deployment.updateMany({ where: { id: row.id, ownerId: null }, data: { ownerId: "adopter-boot", phase: "DISPATCHED", heartbeatAt: new Date() } });
      return settle(...args);
    });
    await recovery.sweep();
    const after = await prisma.deployment.findUnique({ where: { id: row.id } });
    expect(after).toMatchObject({ status: "RUNNING", ownerId: "adopter-boot", phase: "DISPATCHED" });
  });

  it("A4 (ABA): claimed and released again since the read — the stale view still misses; the current view settles once", async () => {
    const app = await newApp();
    const stamp = new Date(Date.now() - 120_000);
    const row = await prisma.deployment.create({
      data: { appId: app.id, status: "RUNNING", ownerId: null, phase: "RECOVERING", agentReqId: `req2-${tag}`, agentServerId: serverId, heartbeatAt: stamp, startedAt: stamp },
    });
    const seen = (d: Deployment) => ({ ownerId: d.ownerId, agentReqId: d.agentReqId, phase: d.phase, heartbeatAt: d.heartbeatAt });
    const settleAs = (d: Deployment, detail: string) => (svc.settleInterrupted as unknown as (...a: unknown[]) => Promise<boolean>).call(svc, d, detail, seen(d));
    await prisma.deployment.updateMany({ where: { id: row.id }, data: { ownerId: "adopter-boot", phase: "DISPATCHED", heartbeatAt: new Date() } });
    await prisma.deployment.updateMany({ where: { id: row.id }, data: { ownerId: null, phase: "RECOVERING" } }); // released again
    await expect(settleAs(row, "stale view")).resolves.toBe(false);
    expect((await prisma.deployment.findUnique({ where: { id: row.id } }))?.status).toBe("RUNNING");
    const now = (await prisma.deployment.findUnique({ where: { id: row.id } })) as Deployment;
    await expect(settleAs(now, "current view")).resolves.toBe(true);
    await expect(settleAs(now, "current view")).resolves.toBe(false);
    expect((await prisma.deployment.findUnique({ where: { id: row.id } }))?.status).toBe("FAILED");
  });
});
