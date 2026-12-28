import { BadRequestException, ForbiddenException } from "@nestjs/common";
import { BackupHealthService } from "./backup-health.service";
import { backupPlace, endpointHost, judgeHealth, type HealthInput } from "./backup-health";

const now = new Date("2026-12-20T12:00:00Z");
const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);
const day = { cron: null, intervalHours: 24 };
const base = (o: Partial<HealthInput> = {}): HealthInput => ({
  schedules: [day],
  lastOk: { at: ago(2), place: "remote" },
  lastRun: { at: ago(2), failed: false },
  firstRunAt: ago(500),
  waitingSince: null,
  test: { windowMs: null, lastPassAt: ago(24), lastVerdict: "passed" },
  ...o,
});
const verdict = (o: Partial<HealthInput>) => judgeHealth(base(o), now);

describe("judgeHealth", () => {
  it("a recent off-server backup with a passed test is healthy, with nothing left unsaid", () => {
    expect(verdict({})).toEqual({ state: "healthy", problems: [], unknown: null });
  });
  it.each<[string, Partial<HealthInput>, string[]]>([
    ["no schedule", { schedules: [] }, ["no_schedule"]],
    ["twice the interval passed", { lastOk: { at: ago(49), place: "remote" } }, ["overdue"]],
    ["a schedule that only ever failed is late from its first try", { lastOk: null, lastRun: { at: ago(1), failed: true }, firstRunAt: ago(72) }, ["overdue", "backup_failed"]],
    ["the newest run failed after a good one", { lastRun: { at: ago(1), failed: true } }, ["backup_failed"]],
    ["only on the server's disk", { lastOk: { at: ago(2), place: "local" } }, ["same_server"]],
    ["storage that runs on the same server", { lastOk: { at: ago(2), place: "same_server" } }, ["same_server"]],
    ["never tested", { test: { windowMs: null, lastPassAt: null, lastVerdict: null } }, ["test_missing"]],
    ["tested too long ago", { test: { windowMs: 48 * 3_600_000, lastPassAt: ago(49), lastVerdict: "passed" } }, ["test_missing"]],
    ["the last test failed", { test: { windowMs: null, lastPassAt: ago(30), lastVerdict: "failed" } }, ["test_failed"]],
    ["several at once, worst first", { schedules: [], lastOk: { at: ago(2), place: "local" }, test: { windowMs: null, lastPassAt: null, lastVerdict: "failed" } }, ["test_failed", "no_schedule", "same_server"]],
  ])("%s", (_n, o, problems) => {
    expect(verdict(o)).toMatchObject({ state: "problem", problems });
  });
  it("just inside twice the interval is not late, and the more frequent of two schedules decides", () => {
    expect(verdict({ lastOk: { at: ago(47), place: "remote" } }).problems).toEqual([]);
    expect(verdict({ lastOk: { at: ago(47), place: "remote" }, schedules: [day, { cron: null, intervalHours: 6 }] }).problems).toEqual(["overdue"]);
  });
  it.each<[string, Partial<HealthInput>, string]>([
    ["nothing ever ran", { lastOk: null, lastRun: null, firstRunAt: null, waitingSince: ago(1) }, "first_backup_pending"],
    ["nothing ever ran and nobody has looked", { lastOk: null, lastRun: null, firstRunAt: null }, "first_backup_pending"],
    ["a schedule nobody can read", { schedules: [{ cron: "nonsense", intervalHours: null }] }, "schedule_unreadable"],
    ["the storage is gone", { lastOk: { at: ago(2), place: "removed" } }, "destination_removed"],
  ])("what cannot be told is unknown, never healthy: %s", (_n, o, unknown) => {
    expect(verdict(o)).toEqual({ state: "unknown", problems: [], unknown });
  });
  it("a first backup that never came is late once the window passed", () => {
    expect(verdict({ lastOk: null, lastRun: null, firstRunAt: null, waitingSince: ago(50) }).problems).toEqual(["overdue"]);
  });
  it("a volume has no restore test, so none is missing", () => {
    expect(verdict({ test: null }).state).toBe("healthy");
  });
});

describe("backupPlace", () => {
  const server = { hostname: "db-1", publicIp: "203.0.113.7", publicIpv6: "2001:db8::7", reportedIps: ["10.0.0.7"] };
  const s3 = (s3Endpoint: string | null) => ({ type: "S3" as const, s3Endpoint, sftpHost: null });
  it.each([
    ["https://s3.example.com", "remote"],
    [null, "remote"],
    ["http://203.0.113.7:9000", "same_server"],
    ["10.0.0.7:9000", "same_server"],
    ["https://[2001:db8::7]:9000", "same_server"],
    ["http://localhost:9000", "same_server"],
    ["http://127.0.0.1:9000", "same_server"],
    ["http://203.0.113.70:9000", "remote"],
  ])("storage at %s is %s", (endpoint, place) => expect(backupPlace("d", s3(endpoint), server)).toBe(place));
  it("no destination and a LOCAL one are the server's own disk; one that is gone is removed", () => {
    expect(backupPlace(null, null, server)).toBe("local");
    expect(backupPlace("d", { type: "LOCAL", s3Endpoint: null, sftpHost: null }, server)).toBe("local");
    expect(backupPlace("d", null, server)).toBe("removed");
    expect(backupPlace("d", { type: "SFTP", s3Endpoint: null, sftpHost: "DB-1" }, server)).toBe("same_server");
    expect(backupPlace(null, null, server, true)).toBe("other_server");
  });
  it("reads a host the way people type it", () => {
    expect(endpointHost("s3.example.com")).toBe("s3.example.com");
    expect(endpointHost("https://S3.example.com/x")).toBe("s3.example.com");
    expect(endpointHost("http://")).toBeNull();
  });
});

describe("the volumes of a clustered app", () => {
  const health = async (run: Record<string, unknown>, dest: Record<string, unknown>[] = [], missingAlertWait = jest.fn().mockResolvedValue(null)) => {
    const none = { groupBy: jest.fn().mockResolvedValue([]), findMany: jest.fn().mockResolvedValue([]) };
    const servers = [{ id: "own", name: "old-box", publicIp: "192.0.2.1" }, { id: "w1", name: "worker-1", publicIp: "192.0.2.2" }].map((s) => ({ hostname: null, publicIpv6: null, reportedIps: [], status: "ONLINE", ...s }));
    const row = { appId: "a1", volumeName: "data", status: "SUCCESS", createdAt: ago(2) };
    const prisma = {
      database: none, backup: none, baseBackup: none, restore: none, restoreSkip: none,
      environment: { findMany: jest.fn().mockResolvedValue([]) },
      application: { findMany: jest.fn().mockResolvedValue([{ id: "a1", name: "shop", teamId: "t1", serverId: "own", clusterId: "c1", constraintServerId: "w1", environmentId: "e1", status: "RUNNING", source: "IMAGE", volumes: [{ name: "data", path: "/data" }], volumeBackupEnabled: true, volumeBackupIntervalHours: 24, volumeBackupCron: null, volumeBackupPolicies: [] }]) },
      server: { findMany: jest.fn(async ({ where }: { where: { id: { in: string[] } } }) => servers.filter((s) => where.id.in.includes(s.id))) },
      backupDestination: { findMany: jest.fn().mockResolvedValue(dest) },
      volumeBackup: {
        groupBy: jest.fn(async ({ by }: { by: string[] }) => [{ ...row, ...(by.includes("status") ? { _max: { createdAt: row.createdAt } } : { _min: { createdAt: row.createdAt } }) }]),
        findMany: jest.fn().mockResolvedValue([{ ...row, completedAt: null, destinationId: null, sizeBytes: 5000n, ...run }]),
      },
    };
    const access = { accessByTeam: async () => new Map([["t1", { teamRole: "OWNER", accessedProjects: [], accessedResources: [] }]]), permissionsByTeam: async () => new Map() };
    const svc = new BackupHealthService(prisma as never, access as never, { watchedSince: async () => null, missingAlertWait } as never, {} as never);
    return (await svc.health("u1", now)).volumes[0]!;
  };

  it("a copy on the disk that holds the data is on the same server, not on another one", async () => {
    expect(await health({ hostServerId: "w1" })).toMatchObject({ place: "local", problems: ["same_server"], serverName: "worker-1" });
    expect(await health({ hostServerId: null })).toMatchObject({ place: "other_server" }); // made on the app's own server
  });

  it("an overdue backup says why its alert waits; one that is not overdue is not asked about", async () => {
    const wait = jest.fn().mockResolvedValue("no_channel");
    expect(await health({ createdAt: ago(100) }, [], wait)).toMatchObject({ problems: expect.arrayContaining(["overdue"]), alertWait: "no_channel" });
    expect(wait).toHaveBeenCalledWith("volume", "a1");
    wait.mockClear();
    expect(await health({}, [], wait)).toMatchObject({ alertWait: null });
    expect(wait).not.toHaveBeenCalled();
  });

  it("a storage server that runs on that machine counts as the same server", async () => {
    const dest = (sftpHost: string) => [{ id: "d1", name: "nas", teamId: "t1", type: "SFTP", s3Endpoint: null, sftpHost, encryptionEnabled: false }];
    expect((await health({ destinationId: "d1" }, dest("192.0.2.2"))).place).toBe("same_server");
    expect((await health({ destinationId: "d1" }, dest("192.0.2.1"))).place).toBe("remote");
  });
});

describe("the bulk fix", () => {
  it("one that breaks off does not stop the others or undo them: each gets its own answer, and nothing it was not asked for is written", async () => {
    const cur = { backupEnabled: true, backupCron: "0 4 * * *", backupIntervalHours: null };
    const setSchedule = jest.fn(async (_user: string, id: string, _cfg: unknown) => {
      if (id === "broke") throw new Error("connection lost");
      if (id === "pitr") throw new BadRequestException("not while PITR is on");
      if (id === "theirs") throw new ForbiddenException();
    });
    const prisma = { database: { findUnique: jest.fn(async ({ where }: { where: { id: string } }) => (where.id === "gone" ? null : cur)) } };
    const svc = new BackupHealthService(prisma as never, {} as never, {} as never, { setSchedule } as never);
    expect(await svc.fix("u1", { databaseIds: ["a", "broke", "pitr", "theirs", "gone", "b", "a"], destinationId: "d1" })).toEqual([
      { databaseId: "a", ok: true, error: null, message: null },
      { databaseId: "broke", ok: false, error: "failed", message: null },
      { databaseId: "pitr", ok: false, error: "refused", message: "not while PITR is on" },
      { databaseId: "theirs", ok: false, error: "denied", message: null },
      { databaseId: "gone", ok: false, error: "denied", message: null },
      { databaseId: "b", ok: true, error: null, message: null },
    ]);
    // the schedule stays as each has it, and the retention is not touched
    expect(setSchedule).toHaveBeenLastCalledWith("u1", "b", { enabled: true, cron: "0 4 * * *", intervalHours: undefined, destinationId: "d1" });
  });
});
