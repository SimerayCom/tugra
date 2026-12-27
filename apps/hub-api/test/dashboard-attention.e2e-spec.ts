import { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { BackupHealthService } from "../src/backups/backup-health.service";
import { ReadCoalescer } from "../src/common/read-coalescer";
import { HubHealthService } from "../src/hub-health/hub-health.service";
import { MetricsService } from "../src/metrics/metrics.service";
import { PrismaService } from "../src/prisma/prisma.service";

// certificates are asked for over the network: only the answer of that probe is made up
jest.mock("../src/applications/ssl-probe", () => {
  const real = jest.requireActual("../src/applications/ssl-probe");
  return {
    ...real,
    domainSsl: (host: string, https: boolean) =>
      real.domainSsl(host, https, async () => (host.startsWith("soon") ? { state: "expiring", daysRemaining: 6, validTo: "2027-01-01T00:00:00.000Z", issuer: null } : { state: "error", daysRemaining: null, validTo: null, issuer: null })),
  };
});

const HOUR = 3_600_000;
const ago = (h: number) => new Date(Date.now() - h * HOUR);

/** One example of everything the dashboard's "Needs attention" list can show, who sees it, and what putting a line off does. */
describe("Needs attention (e2e)", () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const run = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const users: Record<string, { id: string; token: string; teamId: string }> = {};
  let teamId = "";
  let appId = "";
  let secondProject = "";
  let updateRunId = "";
  let failedTestId = "";

  const get = async (who: string, q = `?teamId=${teamId}`) => {
    app.get(ReadCoalescer).invalidate();
    return (await request(app.getHttpServer()).get(`/dashboard/attention${q}`).set("Authorization", `Bearer ${users[who].token}`).expect(200)).body as {
      rows: { kind: string; severity: string; total: number; items: { key: string; kind: string; id: string; name: string; since: string | null; ref?: string; canAct: boolean }[] }[];
      counts: Record<string, number>;
      snoozed: { key: string; until: string }[];
      unread: string[];
    };
  };
  const snooze = (who: string, keys: string[], days: number) => request(app.getHttpServer()).post("/dashboard/attention/snooze").set("Authorization", `Bearer ${users[who].token}`).send({ keys, days });

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    prisma = app.get(PrismaService);
    await app.init();
    for (const who of ["owner", "viewer", "scoped", "stranger"]) {
      const r = await request(app.getHttpServer()).post("/auth/register").send({ email: `at-${who}-${run}@tugra.test`, password: "supersecret123" }).expect(201);
      const m = await prisma.membership.findFirstOrThrow({ where: { userId: r.body.user.id } });
      users[who] = { id: r.body.user.id, token: r.body.tokens.accessToken, teamId: m.teamId };
    }
    teamId = users.owner.teamId;
    await prisma.user.updateMany({ where: { id: { in: Object.values(users).map((u) => u.id) } }, data: { isInstanceOwner: false } });
    await prisma.user.update({ where: { id: users.owner.id }, data: { isInstanceOwner: true } });

    const server = await prisma.server.create({ data: { name: "fra-1", teamId, status: "ONLINE", lastSeenAt: ago(0), scanExposedCount: 2, enrollToken: `at-1-${run}` } });
    await prisma.server.create({ data: { name: "fra-2", teamId, status: "OFFLINE", lastSeenAt: ago(0.2), enrollToken: `at-2-${run}` } });
    const envs: string[] = [];
    for (const name of ["one", "two"]) {
      const project = await prisma.project.create({ data: { name, teamId } });
      envs.push((await prisma.environment.create({ data: { name: "production", projectId: project.id } })).id);
      secondProject = project.id;
    }
    await prisma.membership.create({ data: { userId: users.viewer.id, teamId, role: "VIEWER" } });
    await prisma.membership.create({ data: { userId: users.scoped.id, teamId, role: "VIEWER", restrictedAccess: true, accessedProjects: [secondProject] } });

    const mkApp = (name: string, environmentId: string, o: object = {}) => prisma.application.create({ data: { name, teamId, serverId: server.id, environmentId, image: "nginx:1", status: "RUNNING", env: {}, ...o } });
    appId = (await mkApp("api-gateway", envs[0], { domain: "expired.example.com", https: true })).id;
    const fixed = (await mkApp("web-store", envs[1], { domain: "soon.example.com", https: true })).id;
    // served without https on purpose: no certificate to miss
    await mkApp("plain", envs[0], { domain: "plain.example.com", https: false });
    // full privileges that nobody granted are what a deploy refuses
    await mkApp("worker", envs[1], { dockerOptions: "--privileged" });
    for (const [id, status, h] of [[appId, "SUCCESS", 5], [appId, "FAILED", 3], [appId, "CANCELLED", 2], [fixed, "FAILED", 4], [fixed, "SUCCESS", 1]] as const) await prisma.deployment.create({ data: { appId: id, status, createdAt: ago(h) } });

    const down = await prisma.monitor.create({ data: { teamId, name: "web-store", type: "HTTP", target: "https://example.com", status: "DOWN" } });
    // an outage that is over, the one that runs, and a reminder of it
    for (const [h, status, important] of [[9, "DOWN", true], [8, "UP", true], [7, "UP", false], [2, "DOWN", true], [1.5, "DOWN", false], [1, "DOWN", true]] as const) await prisma.heartbeat.create({ data: { monitorId: down.id, status, ms: 0, important, ts: ago(h) } });
    await prisma.monitor.create({ data: { teamId, name: "nightly-report", type: "METRIC", target: "nightly-report", metric: "HEARTBEAT", status: "DOWN" } });
    await prisma.monitor.create({ data: { teamId, name: "paused", type: "HTTP", target: "https://example.com", status: "DOWN", enabled: false } });

    const mkDb = (name: string, environmentId: string, o: object = {}) => prisma.database.create({ data: { name, engine: "POSTGRES", version: "16", image: "postgres:16-alpine", port: 5432, credentials: "x", serverId: server.id, teamId, environmentId, status: "RUNNING", ...o } });
    for (const n of ["analytics", "archive", "reports"]) await mkDb(n, envs[0]);
    const late = await mkDb("orders-pg", envs[1], { backupEnabled: true, backupIntervalHours: 24 });
    const backup = await prisma.backup.create({ data: { databaseId: late.id, status: "SUCCESS", filename: "a.gz", path: "/x", createdBy: "scheduler", createdAt: ago(90), completedAt: ago(90) } });
    failedTestId = (await prisma.restore.create({ data: { databaseId: late.id, backupId: backup.id, kind: "VERIFY", status: "FAILED", exitCode: 1, createdBy: "scheduler", createdAt: ago(80), completedAt: ago(80) } })).id;
    // the nights after it the test could not run: the failure still stands
    await prisma.restoreSkip.create({ data: { databaseId: late.id, backupId: backup.id, reason: "no_disk", createdBy: "scheduler", createdAt: ago(20) } });

    updateRunId = (await prisma.updateRun.create({ data: { fromVersion: "0.0.1", toVersion: "99.0.0", actor: users.owner.id, status: "rolled_back", code: "unhealthy", finishedAt: ago(1), startedAt: new Date(Date.now() + 60_000) } })).id;
    jest.spyOn(app.get(MetricsService), "latestForServers").mockResolvedValue([{ serverId: server.id, sample: { diskUsed: 93, diskTotal: 100 } }] as never);
    const health = app.get(HubHealthService);
    const snapshot = health.snapshot.bind(health);
    jest.spyOn(health, "snapshot").mockImplementation(async () => ({ ...(await snapshot()), warnings: [{ code: "heap_high", value: 91, limit: 80 }] }));
  }, 60_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma.updateRun.deleteMany({ where: { id: updateRunId } });
    await app.close();
  });

  it("the owner sees one line of every kind, in order, with the like ones in one", async () => {
    const { rows, counts, unread, snoozed } = await get("owner");
    expect(rows.map((r) => [r.severity, r.kind, r.total])).toEqual([
      ["down", "server_offline", 1], ["down", "monitor_down", 1], ["down", "ping_missed", 1],
      ["failed", "deploy_failed", 1], ["failed", "restore_test_failed", 1], ["failed", "update_failed", 1], ["failed", "certificate_error", 1],
      ["at_risk", "disk_filling", 1], ["at_risk", "no_backup_schedule", 3], ["at_risk", "backup_overdue", 1], ["at_risk", "exposed_service", 1], ["at_risk", "hub_health", 1],
      ["heads_up", "certificate_expiring", 1], ["heads_up", "app_stopping", 1],
    ]);
    expect(counts).toEqual({ down: 3, failed: 4, at_risk: 7, heads_up: 2 });
    expect(unread).toEqual([]);
    expect(snoozed).toEqual([]);
    expect(rows.find((r) => r.kind === "deploy_failed")!.items[0]).toMatchObject({ id: appId, name: "api-gateway", canAct: true });
    const hoursAgo = (kind: string) => Math.round((Date.now() - Date.parse(rows.find((r) => r.kind === kind)!.items[0].since!)) / (HOUR / 10)) / 10;
    expect(hoursAgo("monitor_down")).toBe(2);
    expect(hoursAgo("restore_test_failed")).toBe(80);
    expect(rows.find((r) => r.kind === "restore_test_failed")!.items[0]).toMatchObject({ ref: failedTestId });
    expect(rows.find((r) => r.kind === "update_failed")!.items[0]).toMatchObject({ id: updateRunId, name: "99.0.0" });
  });

  it("a reader sees the lines without a way to act, and nothing that is the hub owner's", async () => {
    const { rows } = await get("viewer");
    const kinds = rows.map((r) => r.kind);
    expect(kinds).not.toContain("update_failed");
    expect(kinds).not.toContain("hub_health");
    expect(kinds).toContain("deploy_failed");
    expect(rows.flatMap((r) => r.items).filter((i) => i.canAct)).toEqual([]);
  });

  it("a member of one project sees that project's apps and databases only; a stranger sees nothing", async () => {
    const names = (await get("scoped")).rows.flatMap((r) => r.items).filter((i) => ["deploy_failed", "no_backup_schedule", "backup_overdue", "restore_test_failed", "app_stopping", "certificate_error", "certificate_expiring"].includes(i.kind)).map((i) => `${i.kind} ${i.name}`);
    expect(names.sort()).toEqual(["app_stopping worker", "backup_overdue orders-pg", "certificate_expiring soon.example.com", "restore_test_failed orders-pg"]);
    expect((await get("stranger")).rows).toEqual([]);
    expect((await get("stranger", "")).rows).toEqual([]);
  });

  it("an API token of the owner is not given what is the hub owner's", async () => {
    const pat = await request(app.getHttpServer()).post("/api-tokens").set("Authorization", `Bearer ${users.owner.token}`).send({ name: "read", scopes: ["admin"] }).expect(201);
    const r = await request(app.getHttpServer()).get(`/dashboard/attention?teamId=${teamId}`).set("Authorization", `Bearer ${pat.body.token}`).expect(200);
    const kinds = r.body.rows.map((x: { kind: string }) => x.kind);
    expect(kinds).toContain("server_offline");
    expect(kinds).not.toContain("update_failed");
    expect(kinds).not.toContain("hub_health");
  });

  it("a line put off is gone for that person alone, comes back when its time is over, and the next failure is a new line", async () => {
    const key = (await get("owner")).rows.find((r) => r.kind === "deploy_failed")!.items[0].key;
    await snooze("owner", [key], 7).expect(200);
    const put = await get("owner");
    expect(put.rows.map((r) => r.kind)).not.toContain("deploy_failed");
    expect(put.counts.failed).toBe(3);
    expect(put.snoozed).toMatchObject([{ key }]);
    expect(Date.parse(put.snoozed[0].until) - Date.now()).toBeGreaterThan(6.9 * 24 * HOUR);
    expect((await get("viewer")).rows.map((r) => r.kind)).toContain("deploy_failed");

    await prisma.attentionSnooze.updateMany({ where: { userId: users.owner.id }, data: { until: ago(0.01) } });
    expect((await get("owner")).rows.map((r) => r.kind)).toContain("deploy_failed");

    await snooze("owner", [key], 1).expect(200);
    await prisma.deployment.create({ data: { appId, status: "FAILED", createdAt: ago(0.5) } });
    expect((await get("owner")).rows.find((r) => r.kind === "deploy_failed")!.items[0].key).not.toBe(key);

    await snooze("owner", [key], 0).expect(200);
    expect(await prisma.attentionSnooze.count({ where: { userId: users.owner.id } })).toBe(0);
    await snooze("owner", [key], 30).expect(400);
  });

  it("an app that was put right is gone at once, though not every app is judged each time", async () => {
    const worker = await prisma.application.findFirstOrThrow({ where: { teamId, name: "worker" } });
    expect((await get("owner")).rows.map((r) => r.kind)).toContain("app_stopping");
    await prisma.application.update({ where: { id: worker.id }, data: { dockerOptions: null } });
    expect((await get("owner")).rows.map((r) => r.kind)).not.toContain("app_stopping");
    await prisma.application.update({ where: { id: worker.id }, data: { dockerOptions: "--privileged" } });
  });

  it("a hub that cannot read its own database or cache is not called well", async () => {
    const health = app.get(HubHealthService);
    const real = await health.snapshot();
    const spy = jest.spyOn(health, "snapshot").mockResolvedValue({ ...real, warnings: [], redis: null });
    expect((await get("owner")).unread).toEqual(["hub"]);
    spy.mockResolvedValue({ ...real, warnings: [{ code: "heap_high", value: 91, limit: 80 }] });
  });

  it("a source that cannot be read is named and the rest is still there", async () => {
    const spy = jest.spyOn(app.get(BackupHealthService), "health").mockRejectedValue(new Error("no answer"));
    const { rows, unread } = await get("owner");
    spy.mockRestore();
    expect(unread).toEqual(["backups"]);
    expect(rows.map((r) => r.kind)).toContain("server_offline");
    expect(rows.map((r) => r.kind)).not.toContain("no_backup_schedule");
  });
});
