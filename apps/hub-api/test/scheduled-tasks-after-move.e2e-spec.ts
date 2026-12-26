import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PrismaService } from "../src/prisma/prisma.service";
import { AgentWsServer } from "../src/agent-gateway/agent-ws.server";

/**
 * Matrix row 58, against a REAL Postgres: an app's scheduled task follows the app to the target server. The move is the real one (the cutover
 * transaction of a never-deployed app runs end to end through the HTTP API, the same `Application.serverId` flip every move makes); then the
 * task is run, and the command is proven to have been sent to the SECOND server's agent and to the first server's not at all. The agents
 * are fakes that record (server, command); nothing else is replaced.
 */
describe("Scheduled tasks after an app move (e2e, row 58)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let sent: Array<{ serverId: string; cmd: string }> = [];
  const email = `task-move-${Date.now()}-${Math.floor(Math.random() * 1e6)}@tugra.test`;
  const password = "supersecret123";
  let teamId = "";
  let token = "";
  let s1 = "";
  let s2 = "";
  const auth = () => ({ Authorization: `Bearer ${token}` });
  const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 8000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error("timed out waiting");
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    // the two servers' agents: each command a task sends is recorded with the server it was sent to
    jest.spyOn(app.get(AgentWsServer), "sendCommand").mockImplementation((async (serverId: string, cmd: string) => {
      sent.push({ serverId, cmd });
      return { exitCode: 0, output: `ran on ${serverId}` };
    }) as never);
    await app.listen(0);
    const reg = await request(app.getHttpServer()).post("/auth/register").send({ email, password, name: "T" }).expect(201);
    token = reg.body.tokens.accessToken;
    teamId = (await prisma.membership.findFirst({ where: { userId: reg.body.user.id } }))!.teamId;
    s1 = (await request(app.getHttpServer()).post("/servers").set(auth()).send({ name: "node-a", teamId }).expect(201)).body.server.id;
    s2 = (await request(app.getHttpServer()).post("/servers").set(auth()).send({ name: "node-b", teamId }).expect(201)).body.server.id;
  });
  beforeEach(() => {
    sent = [];
  });
  afterAll(async () => {
    await prisma.appMove.deleteMany({ where: { teamId } }).catch(() => undefined);
    await prisma.team.deleteMany({ where: { id: teamId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { email } }).catch(() => undefined);
    await app.close();
  });

  it("the task, created while the app is on the first server, runs on the second server after the move and never reaches the first again", async () => {
    const appId = (await request(app.getHttpServer()).post("/apps").set(auth()).send({ name: "cron-app", serverId: s1, image: "nginx:alpine" }).expect(201)).body.id as string;
    const task = (await request(app.getHttpServer()).post(`/apps/${appId}/tasks`).set(auth()).send({ name: "nightly", schedule: "0 3 * * *", command: "php artisan schedule:run", timezone: "Europe/Istanbul" }).expect(201)).body;

    // before the move: run-now reaches the first server's agent
    await request(app.getHttpServer()).post(`/apps/${appId}/tasks/${task.id}/run`).set(auth()).expect((r) => expect([200, 201, 202, 204]).toContain(r.status));
    await waitFor(async () => sent.length > 0);
    expect(sent.map((c) => c.serverId)).toEqual([s1]);
    expect(sent[0].cmd).toContain("php artisan schedule:run");

    // the move (real cutover transaction)
    await request(app.getHttpServer()).post(`/apps/${appId}/move`).set(auth()).send({ targetServerId: s2, confirmName: "cron-app" }).expect(202);
    const moved = await waitFor(async () => {
      const a = await prisma.application.findUnique({ where: { id: appId } });
      const m = await prisma.appMove.findFirst({ where: { appId } });
      return a!.serverId === s2 && m?.phase === "COMPLETED" ? a : null;
    });
    expect(moved.serverId).toBe(s2);

    // the task row is untouched by the move: same id, schedule, command and zone, still enabled
    const after = (await prisma.scheduledTask.findUnique({ where: { id: task.id } }))!;
    expect(after).toMatchObject({ appId, name: "nightly", schedule: "0 3 * * *", command: "php artisan schedule:run", timezone: "Europe/Istanbul", enabled: true });

    // after the move: the same run-now, and the scheduler's own entry point, reach the SECOND server's agent only
    sent = [];
    await request(app.getHttpServer()).post(`/apps/${appId}/tasks/${task.id}/run`).set(auth()).expect((r) => expect([200, 201, 202, 204]).toContain(r.status));
    await waitFor(async () => sent.length > 0);
    const { ScheduledTaskRunnerService } = await import("../src/scheduled-tasks/scheduled-task-runner.service");
    await app.get(ScheduledTaskRunnerService).runTask(task.id);
    expect(sent.length).toBe(2);
    expect(sent.map((c) => c.serverId)).toEqual([s2, s2]);
    expect(sent.some((c) => c.serverId === s1)).toBe(false);
    expect(sent.every((c) => c.cmd.includes("php artisan schedule:run"))).toBe(true);

    // and each run is recorded as having run
    await waitFor(async () => (await prisma.scheduledTaskRun.count({ where: { taskId: task.id, status: "RUNNING" } })) === 0); // run-now does not wait for its run to end
    const runs = await prisma.scheduledTaskRun.findMany({ where: { taskId: task.id }, orderBy: { startedAt: "asc" } });
    expect(runs.map((r) => r.status)).toEqual(["SUCCESS", "SUCCESS", "SUCCESS"]);
    expect(runs.slice(1).every((r) => r.output === `ran on ${s2}`)).toBe(true);
  });
});
