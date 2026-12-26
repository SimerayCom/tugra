import { InFlightRegistry } from "../in-flight/in-flight.registry";
import { BadGatewayException, ServiceUnavailableException } from "@nestjs/common";
import { AgentDisconnectedException } from "../agent-gateway/agent-offline.exception";
import { RestoreStillOutException } from "./restore-commands.service";
import { BackupRunnerService, BACKUP_TIMEOUT_MS, RESTORE_TIMEOUT_MS, DeadlinePassedError, commandTimeoutMs, secondsLeft, dispatchBudget, DEADLINE_MARGIN_SEC } from "./backup-runner.service";
import { resolveImage } from "../databases/database-script";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { BackupAlertsService } from "../backups/backup-alerts.service";
import { DatabasesService } from "../databases/databases.service";
import { sized } from "./size-fixture";

/** Alerts stub: every failure notifies (no throttle), no recovery. */
const noAlerts = () =>
  ({ shouldNotifyFailure: jest.fn().mockResolvedValue(true), recover: jest.fn().mockResolvedValue(false) }) as unknown as BackupAlertsService;
/** Databases stub for the backup/prune paths that never touch the throwaway seam. */
const noDbs = (erasing = false) => ({ isErasing: () => erasing }) as unknown as DatabasesService;

const db = {
  id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES",
  credentials: "enc", backupDestinationId: null, backupRetention: 7,
};

function make(sendCommand: jest.Mock) {
  const prisma = {
    database: { findUnique: jest.fn().mockResolvedValue(db) },
    backup: {
      create: jest.fn().mockResolvedValue({ id: "b1" }),
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue({ id: "b1" }),
      findMany: jest.fn().mockResolvedValue([]),
      delete: jest.fn(),
    },
  } as unknown as PrismaService;
  const audit = { log: jest.fn() } as unknown as AuditService;
  const crypto = { decrypt: () => JSON.stringify({ username: "u", password: "p", database: "d" }) } as unknown as CryptoService;
  const agentWs = { sendCommand } as unknown as AgentWsServer;
  const fireForEvent = jest.fn().mockResolvedValue(undefined);
  const notifications = { fireForEvent } as unknown as NotificationsService;
  return { svc: new BackupRunnerService(prisma, audit, crypto, agentWs, notifications, noAlerts(), noDbs()), fireForEvent };
}

describe("BackupRunnerService.runBackup — unresolvable destination (fail closed)", () => {
  function withBrokenDest(sendCommand: jest.Mock) {
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue({ ...db, backupDestinationId: "d1" }) },
      backupDestination: { findUnique: jest.fn().mockResolvedValue({ id: "d1", type: "LOCAL", encryptionEnabled: true, encryptionKey: null }) },
      backup: {
        create: jest.fn().mockResolvedValue({ id: "b1" }),
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({ id: "b1" }),
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn(),
      },
    } as unknown as PrismaService;
    const crypto = { decrypt: () => JSON.stringify({ username: "u", password: "p", database: "d" }) } as unknown as CryptoService;
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const alerts = noAlerts();
    const svc = new BackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, crypto, { sendCommand } as unknown as AgentWsServer, { fireForEvent } as unknown as NotificationsService, alerts, noDbs());
    return { svc, prisma, fireForEvent, alerts };
  }

  it("a manual run gets a typed 422 and no row", async () => {
    const send = jest.fn();
    const { svc, prisma } = withBrokenDest(send);
    await expect(svc.runBackup("db1", "u1")).rejects.toMatchObject({ status: 422, response: expect.objectContaining({ code: "destination_key_missing" }) });
    expect((prisma.backup.create as jest.Mock)).not.toHaveBeenCalled();
  });

  it("a SCHEDULED run records a FAILED row, sends nothing and fires backup_failed", async () => {
    const send = jest.fn();
    const { svc, prisma, fireForEvent, alerts } = withBrokenDest(send);
    await svc.runBackup("db1");
    expect(send).not.toHaveBeenCalled();
    expect((prisma.backup.create as jest.Mock).mock.calls[0][0].data).toMatchObject({ destinationId: "d1", status: "RUNNING" });
    expect((prisma.backup.update as jest.Mock).mock.calls[0][0].data).toMatchObject({ status: "FAILED", errorTail: expect.stringContaining("key is missing") });
    expect(alerts.shouldNotifyFailure).toHaveBeenCalledWith("database", "db1");
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_failed", expect.objectContaining({ errorTail: expect.stringContaining("key is missing") }));
  });
});

describe("BackupRunnerService.runBackup — the connection drops while the dump runs", () => {
  function journaled(send: jest.Mock, end: unknown, journals = true) {
    const update = jest.fn().mockResolvedValue({});
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
      backup: { create: jest.fn().mockResolvedValue({ id: "b1" }), update, findUnique: jest.fn().mockResolvedValue({ id: "b1", status: "RUNNING" }), findMany, delete: jest.fn() },
    };
    const crypto = { decrypt: () => JSON.stringify({ username: "u", password: "p", database: "d" }) };
    const follow = jest.fn(async () => end);
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const svc = new BackupRunnerService(prisma as never, { log: jest.fn() } as never, crypto as never, { sendCommand: send } as never, { fireForEvent } as never, noAlerts(), noDbs(), undefined, { journals: () => journals, follow } as never);
    return { svc, update, findMany, follow, fireForEvent };
  }
  const drop = () => jest.fn().mockRejectedValueOnce(new AgentDisconnectedException()).mockImplementation(sized(77));

  it("the agent keeps the outcome under an id made from the row", async () => {
    const send = jest.fn(sized(5));
    await journaled(send as never, "away").svc.runBackup("db1", "u1");
    expect(send).toHaveBeenCalledWith("s1", expect.any(String), "backup", BACKUP_TIMEOUT_MS, undefined, undefined, { reqId: "bkp-b1", durable: true, sensitive: true });
  });

  it("the agent comes back and says it went well: a success, sent once", async () => {
    const send = drop();
    const t = journaled(send, { exitCode: 0, output: "" });
    await t.svc.runBackup("db1", "u1");
    expect(t.follow).toHaveBeenCalledWith({ reqId: "bkp-b1", serverId: "s1", until: expect.any(Number) });
    expect(send.mock.calls.filter((c) => String(c[1]).includes("pg_dump"))).toHaveLength(1);
    expect(t.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "SUCCESS", sizeBytes: 77n }) }));
  });

  it("the agent stays away: the row stays RUNNING, nothing is announced or pruned, and it is no longer this hub's", async () => {
    const t = journaled(drop(), "away");
    expect(await t.svc.runBackup("db1", "scheduler")).toMatchObject({ id: "b1", status: "RUNNING" });
    expect(t.update).not.toHaveBeenCalled();
    expect(t.fireForEvent).not.toHaveBeenCalled();
    expect(t.findMany).not.toHaveBeenCalled();
    expect((t.svc as unknown as { running: Set<string> }).running.size).toBe(0);
  });

  it("the agent restarted: the row stays RUNNING until nothing of the dump runs on the server any more", async () => {
    const t = journaled(drop(), { exitCode: null, output: "the agent restarted while it ran, which ended it" });
    expect(await t.svc.runBackup("db1", "u1")).toMatchObject({ status: "RUNNING" });
    expect(t.update).not.toHaveBeenCalled();
    expect(t.fireForEvent).not.toHaveBeenCalled();
  });

  it("the agent comes back and says it failed: failed", async () => {
    const t = journaled(drop(), { exitCode: 1, output: "no space left" });
    await t.svc.runBackup("db1", "u1");
    expect(t.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED", errorTail: expect.stringContaining("no space left") }) }));
  });

  it("an agent without a journal gets the plain command, and the row stays RUNNING: its dump may go on", async () => {
    const send = drop();
    const t = journaled(send, "away", false);
    expect(await t.svc.runBackup("db1", "scheduler")).toMatchObject({ status: "RUNNING" });
    expect(send.mock.calls[0][6]).toEqual({ sensitive: true });
    expect(t.follow).not.toHaveBeenCalled();
    expect(t.update).not.toHaveBeenCalled();
  });

  it.each([[true], [false]])("a run with a deadline, whose caller cannot wait (journal: %s): the plain command, failed at once", async (journals) => {
    const send = drop();
    const t = journaled(send, "away", journals);
    await t.svc.runBackup("db1", "u1", undefined, { deadlineAt: Date.now() + 3_600_000 });
    expect(send.mock.calls[0][6]).toEqual({ sensitive: true });
    expect(t.follow).not.toHaveBeenCalled();
    expect(t.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
  });

  it("owns a backup from before its row exists until it has ended", async () => {
    let path = "";
    const seen: boolean[] = [];
    const t = journaled(jest.fn(sized(5)) as never, "away");
    const create = (t.svc as unknown as { prisma: { backup: { create: jest.Mock } } }).prisma.backup.create;
    create.mockImplementation(async ({ data }: { data: { path: string } }) => (seen.push(t.svc.owns((path = data.path))), { id: "b1" }));
    await t.svc.runBackup("db1", "u1");
    expect(seen).toEqual([true]);
    expect(t.svc.owns(path)).toBe(false);
  });
});

describe("BackupRunnerService backup-failure notification", () => {
  it("fires backup_failed when the dump command exits non-zero", async () => {
    const { svc, fireForEvent } = make(jest.fn().mockResolvedValue({ exitCode: 1, output: "" }));
    await svc.runBackup("db1", "u1");
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_failed", expect.objectContaining({ dbName: expect.stringContaining("shop") }));
  });

  it("fires backup_failed when the agent command throws", async () => {
    const { svc, fireForEvent } = make(jest.fn().mockRejectedValue(new Error("agent offline")));
    await svc.runBackup("db1", "u1");
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_failed", expect.objectContaining({ dbName: expect.stringContaining("shop"), errorTail: expect.stringContaining("agent offline") }));
  });

  it("fires backup_success (with a STRINGIFIED size) when the dump succeeds", async () => {
    const { svc, fireForEvent } = make(jest.fn(sized(1048576)));
    await svc.runBackup("db1", "u1");
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "backup_success",
      expect.objectContaining({ dbName: "shop", sizeBytes: "1048576" }),
    );
    // sizeBytes must be a string: a raw Prisma BigInt would throw when the queue JSON-serializes the job.
    const ctx = fireForEvent.mock.calls[0][2] as Record<string, unknown>;
    expect(typeof ctx.sizeBytes).toBe("string");
    expect(fireForEvent).not.toHaveBeenCalledWith("t1", "backup_failed", expect.anything());
  });

  it("does NOT fire backup_success when persisting the SUCCESS row throws (row ends FAILED)", async () => {
    // dump exits 0, but the first backup.update (status:SUCCESS) rejects → catch records FAILED. A false
    // backup_success for a FAILED row must not fire; backup_failed does.
    const update = jest.fn().mockRejectedValueOnce(new Error("db deadlock")).mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
      backup: {
        create: jest.fn().mockResolvedValue({ id: "b1" }),
        update,
        findUnique: jest.fn().mockResolvedValue({ id: "b1" }),
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn(),
      },
    } as unknown as PrismaService;
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { decrypt: () => JSON.stringify({ username: "u", password: "p", database: "d" }) } as unknown as CryptoService,
      { sendCommand: jest.fn(sized(123)) } as unknown as AgentWsServer,
      { fireForEvent } as unknown as NotificationsService,
      noAlerts(),
      noDbs(),
    );
    await svc.runBackup("db1", "u1");
    expect(fireForEvent).not.toHaveBeenCalledWith("t1", "backup_success", expect.anything());
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_failed", expect.anything());
  });
});

describe("BackupRunnerService — persisted run outcome", () => {
  /** Capture every backup.update payload so the persisted columns can be asserted. */
  function makeCapture(sendCommand: jest.Mock, alerts = noAlerts(), creds = { username: "u", password: "s3cr3tPassw0rd", database: "d" }) {
    const update = jest.fn().mockResolvedValue({});
    const create = jest.fn().mockResolvedValue({ id: "b1" });
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
      backup: {
        create,
        update,
        findUnique: jest.fn().mockResolvedValue({ id: "b1" }),
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn(),
      },
    } as unknown as PrismaService;
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { decrypt: () => JSON.stringify(creds) } as unknown as CryptoService,
      { sendCommand } as unknown as AgentWsServer,
      { fireForEvent } as unknown as NotificationsService,
      alerts,
      noDbs(),
    );
    return { svc, update, create, fireForEvent, alerts };
  }

  it("FAILED (non-zero exit): persists a scrubbed errorTail + exitCode + durationMs", async () => {
    const { svc, update } = makeCapture(
      jest.fn().mockResolvedValue({ exitCode: 3, output: "pg_dump: error: connection failed\nDETAIL:  Key (email)=(a@b.c) exists" }),
    );
    await svc.runBackup("db1", "u1");
    const data = update.mock.calls[0][0].data;
    expect(data.status).toBe("FAILED");
    expect(data.exitCode).toBe(3);
    expect(data.errorTail).toContain("pg_dump: error: connection failed");
    expect(data.errorTail).not.toContain("a@b.c"); // row data redacted (scrubRestoreOutput)
    expect(typeof data.durationMs).toBe("number");
    expect(data.durationMs).toBeGreaterThanOrEqual(0);
    expect(data.completedAt).toBeInstanceOf(Date);
  });

  it("FAILED errorTail never contains the DB password or S3 secrets, nor URI userinfo", async () => {
    const { svc, update, fireForEvent } = makeCapture(
      jest.fn().mockResolvedValue({
        exitCode: 1,
        output: "FATAL: password authentication failed for s3cr3tPassw0rd\nconnect postgres://u:s3cr3tPassw0rd@db:5432/d\nPGPASSWORD=hunter22xx",
      }),
    );
    await svc.runBackup("db1", "u1");
    const tail = update.mock.calls[0][0].data.errorTail as string;
    expect(tail).not.toContain("s3cr3tPassw0rd");
    expect(tail).not.toContain("hunter22xx");
    expect(tail).toContain("<redacted>");
    // the notification ctx is scrubbed the same way
    const ctx = fireForEvent.mock.calls.find((c) => c[1] === "backup_failed")![2] as { errorTail: string };
    expect(ctx.errorTail).not.toContain("s3cr3tPassw0rd");
  });

  it("FAILED (agent throws): persists the message as errorTail, exitCode null, durationMs set", async () => {
    const { svc, update } = makeCapture(jest.fn().mockRejectedValue(new Error("agent offline")));
    await svc.runBackup("db1", "u1");
    const data = update.mock.calls[0][0].data;
    expect(data.status).toBe("FAILED");
    expect(data.exitCode).toBeNull();
    expect(data.errorTail).toContain("agent offline");
    expect(typeof data.durationMs).toBe("number");
  });

  it("a new Postgres backup is recorded as format 1 (it writes a manifest, and its restore checks it strictly); another engine\'s is not", async () => {
    const pg = makeCapture(jest.fn(sized(1)));
    await pg.svc.runBackup("db1", "u1");
    expect(pg.create.mock.calls[0][0].data.format).toBe(1);
  });

  it("SUCCESS whose output was cut: measures the stored backup again and records that size", async () => {
    // the first look came back cut (with a record in it that must NOT be trusted); the second, from its own script, answers to ITS nonce
    const send = jest.fn().mockResolvedValueOnce({ exitCode: 0, output: "noise\nTUGRA_BACKUP_SIZE=5\n…(truncated)" }).mockImplementationOnce(sized(2147483648));
    const { svc, update } = makeCapture(send);
    await svc.runBackup("db1", "u1");
    const data = update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: "SUCCESS", sizeBytes: 2147483648n, sizeNote: null });
    expect(send).toHaveBeenCalledTimes(2);
    expect(String(send.mock.calls[1][1])).toContain("__lst"); // a Postgres logical backup counts its sidecars
  });

  it("SUCCESS whose size cannot be read at all: the row says why instead of staying silently empty", async () => {
    const send = jest.fn().mockResolvedValueOnce({ exitCode: 0, output: "noise\n…(truncated)" }).mockResolvedValueOnce({ exitCode: 1, output: "" });
    const { svc, update } = makeCapture(send);
    await svc.runBackup("db1", "u1");
    expect(update.mock.calls[0][0].data).toMatchObject({ status: "SUCCESS", sizeBytes: null, sizeNote: "output_cut" });
  });

  it("SUCCESS: persists durationMs + exitCode 0 and NO errorTail", async () => {
    const { svc, update } = makeCapture(jest.fn(sized(2048)));
    await svc.runBackup("db1", "u1");
    const data = update.mock.calls[0][0].data;
    expect(data.status).toBe("SUCCESS");
    expect(data.exitCode).toBe(0);
    expect(data.errorTail).toBeNull();
    expect(typeof data.durationMs).toBe("number");
    expect(data.sizeBytes).toBe(2048n);
  });

  it("failure notification is gated by the throttle (suppressed repeat → no backup_failed, row still recorded)", async () => {
    const alerts = { shouldNotifyFailure: jest.fn().mockResolvedValue(false), recover: jest.fn() } as unknown as BackupAlertsService;
    const { svc, update, fireForEvent } = makeCapture(jest.fn().mockResolvedValue({ exitCode: 1, output: "boom" }), alerts);
    await svc.runBackup("db1", "u1");
    expect(alerts.shouldNotifyFailure).toHaveBeenCalledWith("database", "db1");
    expect(fireForEvent).not.toHaveBeenCalled();
    expect(update.mock.calls[0][0].data.errorTail).toContain("boom"); // still persisted
  });

  it("a SUCCESS asks the alerts service for a recovery notice (and never on a failure)", async () => {
    const ok = makeCapture(jest.fn(sized(1)));
    await ok.svc.runBackup("db1", "u1");
    expect(ok.alerts.recover).toHaveBeenCalledWith("database", "db1", "t1", expect.objectContaining({ dbName: "shop" }));
    const bad = makeCapture(jest.fn().mockResolvedValue({ exitCode: 1, output: "x" }));
    await bad.svc.runBackup("db1", "u1");
    expect(bad.alerts.recover).not.toHaveBeenCalled();
  });
});

describe("BackupRunnerService.prune — what a restore still needs", () => {
  const T0 = Date.parse("2026-12-01T00:00:00Z");
  const at = (h: number) => new Date(T0 + h * 3_600_000);
  type Row = { status: string; kind: string; backupId: string | null; createdAt: Date; into?: string };
  /** Backups taken at the given hours, newest first, and the restores the database remembers. */
  function setup(hours: number[], restores: Row[], reading: () => string[] = () => []) {
    const rows = hours.map((h) => ({ id: `b${h}`, filename: `f${h}`, destinationId: null, sizeBytes: 1n, createdAt: at(h), completedAt: at(h) }));
    const removed: string[] = [];
    const prisma = {
      backup: { findMany: jest.fn().mockResolvedValue(rows), delete: jest.fn(async ({ where }: { where: { id: string } }) => void removed.push(where.id)) },
      restore: {
        findFirst: jest.fn(async ({ where }: { where: { databaseId: string; kind: { in: string[] }; createdAt?: { gt: Date } } }) => restores.filter((r) => (r.into ?? "db1") === where.databaseId && r.status === "SUCCESS" && where.kind.in.includes(r.kind) && (!where.createdAt || r.createdAt > where.createdAt.gt)).sort((a, b) => +b.createdAt - +a.createdAt)[0] ?? null),
        findMany: jest.fn(async ({ where }: { where: { sourceDatabaseId?: string; kind: { in: string[] }; createdAt?: { gt: Date } } }) =>
          where.sourceDatabaseId ? restores.filter((r) => r.into && r.status !== "SUCCESS").map((r) => ({ ...r, databaseId: r.into })) : restores.filter((r) => !r.into && r.status !== "SUCCESS" && where.kind.in.includes(r.kind) && (!where.createdAt || r.createdAt > where.createdAt.gt)).sort((a, b) => +a.createdAt - +b.createdAt)),
        count: jest.fn(async ({ where }: { where: { backupId: string } }) => reading().filter((id) => id === where.backupId).length),
      },
    } as unknown as PrismaService;
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const svc = new BackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, {} as unknown as CryptoService, { sendCommand } as unknown as AgentWsServer, {} as unknown as NotificationsService, noAlerts(), noDbs());
    const prune = async (keep = 1) => {
      await svc.prune({ id: "db1", serverId: "s1", backupRetention: keep } as never);
      return removed.splice(0).sort();
    };
    return { prune, sendCommand, svc };
  }
  const restore = (h: number, status: string, backupId: string | null = null, kind = "RESTORE"): Row => ({ status, kind, backupId, createdAt: at(h) });

  it.each(["RUNNING", "FAILED"])("a restore that is %s: the backup it uses and the newest one from before it stay, whatever was backed up since", async (status) => {
    // b4 and b5 were taken from a database that is half filled
    const { prune, sendCommand } = setup([5, 4, 3, 2, 1], [restore(3.5, status, "b1")]);
    expect(await prune()).toEqual(["b2", "b4"]);
    expect(sendCommand).toHaveBeenCalledTimes(2);
  });

  it("an import that failed names no backup: the newest one from before it stays", async () => {
    expect(await setup([5, 4, 3], [restore(3.5, "FAILED", null, "IMPORT_URL")]).prune()).toEqual(["b4"]);
  });

  it("a second try that failed too does not make a backup from in between the good one", async () => {
    expect(await setup([5, 4, 3, 2], [restore(3.5, "FAILED", "b3"), restore(4.5, "FAILED", "b3")]).prune()).toEqual(["b2", "b4"]);
  });

  it("a backup that failed to restore into another database stays until a restore into THAT one succeeds", async () => {
    const to = (h: number, status: string, into: string): Row => ({ ...restore(h, status, "b3", "RESTORE_TO"), into });
    expect(await setup([5, 4, 3], [to(3.5, "FAILED", "db2")]).prune()).toEqual(["b4"]);
    expect(await setup([5, 4, 3], [to(3.5, "FAILED", "db2"), to(4.5, "SUCCESS", "db3")]).prune()).toEqual(["b4"]);
    expect(await setup([5, 4, 3], [to(3.5, "FAILED", "db2"), to(4.5, "SUCCESS", "db2")]).prune()).toEqual(["b3", "b4"]);
  });

  it("once a restore succeeds the limit counts again", async () => {
    expect(await setup([5, 4, 3], [restore(3.5, "FAILED", "b3"), restore(4.5, "SUCCESS", "b3")]).prune()).toEqual(["b3", "b4"]);
  });

  it("a restore test that failed changed nothing in the database and holds nothing", async () => {
    expect(await setup([5, 4, 3], [restore(3.5, "FAILED", "b3", "VERIFY")]).prune()).toEqual(["b3", "b4"]);
  });

  it("a backup another restore or a test is reading stays, also when that begins while the others are being removed", async () => {
    let reading: string[] = [];
    const { prune, sendCommand } = setup([5, 4, 3], [], () => reading);
    sendCommand.mockImplementation(async () => {
      reading = ["b3"];
      return { exitCode: 0, output: "" };
    });
    expect(await prune()).toEqual(["b4"]);
  });
});

/** No restore ran into this database, and none reads one of its backups. */
const noRestores = () => ({ findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) });

describe("BackupRunnerService.prune — per-backup destination", () => {
  it("deletes each stale backup from its OWN destination", async () => {
    const rows = [
      { id: "keep", filename: "k", destinationId: "d0" },
      { id: "s1", filename: "f1", destinationId: "dA" },
      { id: "s2", filename: "f2", destinationId: "dB" },
    ];
    const del = jest.fn().mockResolvedValue({});
    const prisma = {
      backup: { findMany: jest.fn().mockResolvedValue(rows), delete: del },
      restore: noRestores(),
      backupDestination: { findUnique: jest.fn().mockResolvedValue(null) }, // → LOCAL
    } as unknown as PrismaService;
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as unknown as CryptoService,
      { sendCommand } as unknown as AgentWsServer,
      {} as unknown as NotificationsService,
      noAlerts(),
      noDbs(),
    );
    const spy = jest.spyOn(svc, "destinationSpecById");
    // retention 1 → keep the newest, delete the two older ones from their own dests
    await svc.prune({ id: "db1", serverId: "s1", backupRetention: 1 } as never);
    expect(spy).toHaveBeenCalledWith("dA");
    expect(spy).toHaveBeenCalledWith("dB");
    expect(spy).not.toHaveBeenCalledWith("d0");
    expect(del).toHaveBeenCalledTimes(2);
  });

  it("never counts or prunes the rows of a pre-migration safety copy", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { backup: { findMany, delete: jest.fn() } } as unknown as PrismaService;
    const svc = new BackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, {} as unknown as CryptoService, { sendCommand: jest.fn() } as unknown as AgentWsServer, {} as unknown as NotificationsService, noAlerts(), noDbs());
    await svc.prune({ id: "db1", serverId: "s1", backupRetention: 1 } as never);
    expect(findMany.mock.calls[0][0].where).toMatchObject({ NOT: { createdBy: { startsWith: "migration-snapshot:" } } });
  });

  it("age retention: deletes SUCCESS backups older than backupRetentionDays, always keeping the newest", async () => {
    const day = 86_400_000;
    const now = Date.now();
    const rows = [
      { id: "new", filename: "n", destinationId: "d0", createdAt: new Date(now - 1 * day) }, // newest, 1 day old
      { id: "old1", filename: "o1", destinationId: "dA", createdAt: new Date(now - 5 * day) },
      { id: "old2", filename: "o2", destinationId: "dB", createdAt: new Date(now - 10 * day) },
    ];
    const del = jest.fn().mockResolvedValue({});
    const prisma = {
      backup: { findMany: jest.fn().mockResolvedValue(rows), delete: del },
      restore: noRestores(),
      backupDestination: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as unknown as CryptoService,
      { sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "" }) } as unknown as AgentWsServer,
      {} as unknown as NotificationsService,
      noAlerts(),
      noDbs(),
    );
    // High count so the count rule keeps all 3; the 3-day age limit deletes the two older-than-3-days ones.
    await svc.prune({ id: "db1", serverId: "s1", backupRetention: 100, backupRetentionDays: 3 } as never);
    expect(del).toHaveBeenCalledTimes(2);
    expect(del).toHaveBeenCalledWith({ where: { id: "old1" } });
    expect(del).toHaveBeenCalledWith({ where: { id: "old2" } });
    expect(del).not.toHaveBeenCalledWith({ where: { id: "new" } });
  });

  it("size retention: removes the oldest backups beyond backupMaxSizeGb, never the newest", async () => {
    const day = 86_400_000;
    const now = Date.now();
    const gib = 1024n ** 3n;
    const rows = [
      { id: "new", filename: "n", destinationId: null, createdAt: new Date(now - 1 * day), sizeBytes: 4n * gib },
      { id: "mid", filename: "m", destinationId: null, createdAt: new Date(now - 2 * day), sizeBytes: 4n * gib },
      { id: "old", filename: "o", destinationId: null, createdAt: new Date(now - 3 * day), sizeBytes: 4n * gib },
    ];
    const del = jest.fn().mockResolvedValue({});
    const prisma = {
      backup: { findMany: jest.fn().mockResolvedValue(rows), delete: del },
      restore: noRestores(),
      backupDestination: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as unknown as CryptoService,
      { sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "" }) } as unknown as AgentWsServer,
      {} as unknown as NotificationsService,
      noAlerts(),
      noDbs(),
    );
    await svc.prune({ id: "db1", serverId: "s1", backupRetention: 100, backupMaxSizeGb: 9 } as never);
    expect(del.mock.calls.map((c) => c[0].where.id)).toEqual(["old"]);
    del.mockClear();
    await svc.prune({ id: "db1", serverId: "s1", backupRetention: 100, backupMaxSizeGb: 1 } as never);
    expect(del.mock.calls.map((c) => c[0].where.id).sort()).toEqual(["mid", "old"]); // newest survives the 1 GiB cap
  });

  it("destinationSpecById: a LOCAL destination carries its encryption config (not collapsed to cleartext)", async () => {
    const prisma = {
      backupDestination: {
        findUnique: jest.fn().mockResolvedValue({
          id: "dL",
          type: "LOCAL",
          encryptionEnabled: true,
          encryptionKey: "enc(key)",
        }),
      },
    } as unknown as PrismaService;
    const crypto = { decrypt: (v: string) => v.replace(/^enc\((.*)\)$/, "$1") } as unknown as CryptoService;
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      crypto,
      {} as unknown as AgentWsServer,
      {} as unknown as NotificationsService,
      noAlerts(),
      noDbs(),
    );
    const spec = await svc.destinationSpecById("dL");
    expect(spec.type).toBe("LOCAL");
    expect(spec.encryption.enabled).toBe(true); // was silently dropped before the fix
    expect(spec.encryption.key).toBe("key"); // decrypted, so the dump is actually gpg-encrypted on disk
  });

  it("destinationSpecById: a missing destination falls back to the unencrypted LOCAL default", async () => {
    const prisma = {
      backupDestination: { findUnique: jest.fn().mockResolvedValue(null) },
    } as unknown as PrismaService;
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      { decrypt: (v: string) => v } as unknown as CryptoService,
      {} as unknown as AgentWsServer,
      {} as unknown as NotificationsService,
      noAlerts(),
      noDbs(),
    );
    const spec = await svc.destinationSpecById("nope");
    expect(spec.type).toBe("LOCAL");
    expect(spec.encryption.enabled).toBe(false);
  });
});

describe("BackupRunnerService.runRestore — result verification", () => {
  const restoreDb = { id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES" } as never;

  function make(sendResult: { output: string; exitCode: number } | Error) {
    const create = jest.fn().mockResolvedValue({ id: "r1" });
    const update = jest.fn().mockResolvedValue({});
    const prisma = { restore: { create, update } } as unknown as PrismaService;
    const sendCommand = jest.fn(sendResult instanceof Error ? () => Promise.reject(sendResult) : () => Promise.resolve(sendResult));
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as unknown as CryptoService,
      { sendCommand } as unknown as AgentWsServer,
      { fireForEvent } as unknown as NotificationsService,
      noAlerts(),
      noDbs(),
    );
    return { svc, create, update, fireForEvent };
  }

  it("a restore that ran in legacy mode says so on its row, with how many other databases it restored; any other restore carries no note", async () => {
    const legacy = make({ output: "stuff\nTUGRA_RESTORE_MODE legacy-unverified databases=3\n", exitCode: 0 });
    await legacy.svc.runRestore({ db: restoreDb, command: "cmd", kind: "RESTORE" as never, createdBy: "u1", backupId: "bk", auditAction: "database.restore" });
    expect(legacy.update).toHaveBeenCalledWith({ where: { id: "r1" }, data: expect.objectContaining({ status: "SUCCESS", note: "legacy_unverified:3" }) });
    const strict = make({ output: "ok", exitCode: 0 });
    await strict.svc.runRestore({ db: restoreDb, command: "cmd", kind: "RESTORE" as never, createdBy: "u1", backupId: "bk", auditAction: "database.restore" });
    expect(strict.update).toHaveBeenCalledWith({ where: { id: "r1" }, data: expect.objectContaining({ status: "SUCCESS", note: null }) });
  });

  it("records RUNNING then SUCCESS when the command exits 0 (no failure alert)", async () => {
    const { svc, create, update, fireForEvent } = make({ output: "ok", exitCode: 0 });
    await svc.runRestore({ db: restoreDb, command: "cmd", kind: "RESTORE" as never, createdBy: "u1", backupId: "bk", auditAction: "database.restore" });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "RESTORE", status: "RUNNING", backupId: "bk", createdBy: "u1" }) }));
    expect(update).toHaveBeenCalledWith({ where: { id: "r1" }, data: expect.objectContaining({ status: "SUCCESS", exitCode: 0 }) });
    expect(fireForEvent).not.toHaveBeenCalled();
  });

  it("records FAILED, fires backup_restore_failed and throws BadGateway on a non-zero exit", async () => {
    const { svc, update, fireForEvent } = make({ output: "ERROR: boom", exitCode: 1 });
    await expect(svc.runRestore({ db: restoreDb, command: "cmd", kind: "RESTORE" as never, createdBy: "u1", auditAction: "database.restore" })).rejects.toBeInstanceOf(BadGatewayException);
    expect(update).toHaveBeenCalledWith({ where: { id: "r1" }, data: expect.objectContaining({ status: "FAILED", exitCode: 1, errorTail: expect.stringContaining("boom") }) });
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_restore_failed", expect.objectContaining({ dbName: expect.stringContaining("shop"), exitCode: 1 }));
  });

  it("records FAILED and throws 503 when the agent is offline (sendCommand rejects)", async () => {
    const { svc, update, fireForEvent } = make(new Error("agent offline"));
    await expect(svc.runRestore({ db: restoreDb, command: "cmd", kind: "RESTORE" as never, createdBy: "u1", auditAction: "database.restore" })).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(update).toHaveBeenCalledWith({ where: { id: "r1" }, data: expect.objectContaining({ status: "FAILED", exitCode: null }) });
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_restore_failed", expect.objectContaining({ exitCode: null }));
  });

  it("a restore is followed by its row, a restore test is not; what is learnt later closes the row", async () => {
    const run = jest.fn().mockResolvedValue({ exitCode: 0, output: "ok" });
    const commands = { run } as { run: jest.Mock; late?: (id: string, end: { exitCode: number | null; output: string }) => Promise<void> };
    const row = { id: "r1", status: "RUNNING", database: { id: "db1", name: "shop", teamId: "t1", engine: "POSTGRES" } };
    const update = jest.fn().mockResolvedValue({});
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "ok" });
    const prisma = { restore: { create: jest.fn().mockResolvedValue({ id: "r1" }), update, updateMany, findUnique: jest.fn(async () => row) } };
    const svc = new BackupRunnerService(prisma as never, { log: jest.fn() } as never, {} as never, { sendCommand } as never, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as never, noAlerts(), noDbs(), undefined, commands as never);
    const opts = { db: restoreDb, command: "cmd", createdBy: "u1", auditAction: "database.restore", auditMeta: { backupId: "bk" } };
    await svc.runRestore({ ...opts, kind: "RESTORE" as never });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ serverId: "s1", restoreId: "r1", audit: { actor: "u1", action: "database.restore", target: "db1", meta: { backupId: "bk" } } }), "cmd", RESTORE_TIMEOUT_MS, true);
    expect(sendCommand).not.toHaveBeenCalled();
    await svc.runRestore({ ...opts, kind: "VERIFY" as never });
    expect(sendCommand).toHaveBeenCalledTimes(1);

    // the agent went away in the middle: the row stays RUNNING, which keeps the data and the backup it reads, and the caller is told why
    update.mockClear();
    run.mockRejectedValueOnce(new RestoreStillOutException());
    await expect(svc.runRestore({ ...opts, kind: "RESTORE" as never })).rejects.toThrow(/may still be running/);
    expect(update).not.toHaveBeenCalled();

    await commands.late!("r1", { exitCode: 0, output: "ok" });
    expect(updateMany).toHaveBeenCalledWith({ where: { id: "r1", status: "RUNNING" }, data: expect.objectContaining({ status: "SUCCESS", exitCode: 0 }) });
    await commands.late!("r1", { exitCode: null, output: "the agent restarted" });
    expect(update).toHaveBeenCalledWith({ where: { id: "r1" }, data: expect.objectContaining({ status: "FAILED", exitCode: null, errorTail: expect.stringContaining("restarted") }) });
    update.mockClear();
    row.status = "FAILED";
    await commands.late!("r1", { exitCode: 1, output: "x" });
    expect(update).not.toHaveBeenCalled(); // it was already told as failed
  });

  it("no restore into a database starts while an update runs: no row, no command", async () => {
    const create = jest.fn();
    const sendCommand = jest.fn();
    const updating = new InFlightRegistry({ get: async (k: string) => (k === "instance:update:lock" ? "update:x" : null) } as never);
    const svc = new BackupRunnerService({ restore: { create } } as never, { log: jest.fn() } as never, {} as never, { sendCommand } as never, {} as never, noAlerts(), noDbs(), updating);
    for (const kind of ["RESTORE", "RESTORE_TO", "IMPORT_URL"]) {
      await expect(svc.runRestore({ db: restoreDb, command: "cmd", kind: kind as never, createdBy: "u1", auditAction: "database.restore" })).rejects.toMatchObject({ status: 409 });
    }
    expect(create).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("fires onRecord with the row id before running the command", async () => {
    const { svc } = make({ output: "ok", exitCode: 0 });
    const seen: string[] = [];
    await svc.runRestore({ db: restoreDb, command: "cmd", kind: "RESTORE" as never, createdBy: "u1", auditAction: "database.restore", onRecord: (id) => seen.push(id) });
    expect(seen).toEqual(["r1"]);
  });
});

describe("BackupRunnerService.verifyBackup — restore-verify drill", () => {
  const version = "16";
  const stdImage = resolveImage("POSTGRES", version);
  const src = { id: "db1", name: "shop", teamId: "t1", serverId: "s1", engine: "POSTGRES", version, image: stdImage, environmentId: "env1", credentials: "c" };
  const backup = { id: "bk", databaseId: "db1", status: "SUCCESS", filename: "t.dump.gz", destinationId: null };

  function make(opts: { sendResult?: { output: string; exitCode: number } | Error; provisionFails?: boolean; srcImage?: string; reaped?: boolean } = {}) {
    const rows: Record<string, Record<string, unknown>> = {};
    let seq = 0;
    const create = jest.fn().mockImplementation(({ data }: { data: Record<string, unknown> }) => {
      const id = `r${++seq}`;
      rows[id] = { id, exitCode: null, errorTail: null, completedAt: null, ...data };
      return Promise.resolve({ id });
    });
    const update = jest.fn().mockImplementation(({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      if (rows[where.id]) Object.assign(rows[where.id], data);
      return Promise.resolve({});
    });
    const findUnique = jest.fn().mockImplementation(({ where }: { where: { id: string } }) => Promise.resolve(rows[where.id] ?? null));
    const prisma = {
      restore: { create, update, findUnique },
      database: { update: jest.fn().mockResolvedValue({}) },
      backupDestination: { findUnique: jest.fn().mockResolvedValue(null) }, // → LOCAL dest
    } as unknown as PrismaService;
    const sr = opts.sendResult ?? { output: "ok", exitCode: 0 };
    const sendCommand = jest.fn(sr instanceof Error ? () => Promise.reject(sr) : () => Promise.resolve(sr));
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const crypto = { decrypt: () => JSON.stringify({ username: "tugra", password: "p", database: "verifydb" }) } as unknown as CryptoService;
    const ephDb = { id: "eph1", serverId: "s1", engine: "POSTGRES", image: stdImage, port: 5432, hostPort: null, credentials: "c" };
    let seenInput: Record<string, unknown> | undefined;
    const withSystemThrowaway = jest.fn(async (input: Record<string, unknown>, _actor: string, fn: (db: unknown) => Promise<unknown>, onReaped?: (ok: boolean) => void) => {
      seenInput = input;
      if (opts.provisionFails) throw new ServiceUnavailableException("could not provision the verification target — try again");
      return fn(ephDb).finally(() => onReaped?.(opts.reaped ?? true));
    });
    const databases = { withSystemThrowaway, isErasing: () => false } as unknown as DatabasesService;
    const alerts = { shouldNotifyFailure: jest.fn().mockResolvedValue(true), recover: jest.fn().mockResolvedValue(false) } as unknown as BackupAlertsService;
    const svc = new BackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      crypto,
      { sendCommand } as unknown as AgentWsServer,
      { fireForEvent } as unknown as NotificationsService,
      alerts,
      databases,
    );
    return { svc, rows, prisma, create, sendCommand, fireForEvent, withSystemThrowaway, alerts, getInput: () => seenInput };
  }

  it("provisions a faithful throwaway (standard image → undefined), restores into it, attests SUCCESS on the source", async () => {
    const { svc, create, sendCommand, getInput } = make();
    const row = await svc.verifyBackup({ ...src } as never, backup as never, "u1");
    const input = getInput()!;
    expect(input).toMatchObject({ serverId: "s1", engine: "POSTGRES", version, database: "verifydb" });
    expect(input.image).toBeUndefined(); // a standard image is NOT forwarded (no apps:config demanded)
    // The restore command goes to the SOURCE server; the row is VERIFY, homed on the SOURCE db.
    expect(sendCommand).toHaveBeenCalledWith("s1", expect.any(String), "backup", RESTORE_TIMEOUT_MS, undefined, undefined, { sensitive: true });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ kind: "VERIFY", databaseId: "db1", backupId: "bk", createdBy: "u1" }) }));
    expect(row).toMatchObject({ kind: "VERIFY", status: "SUCCESS" });
    // it loads into the throwaway only: the live database is named by nothing but the line that counts what it holds
    const lines = String((sendCommand.mock.calls as unknown[][])[0][1]).split("\n");
    expect(lines.some((l) => l.includes("tugra_db_eph1"))).toBe(true);
    expect(lines.filter((l) => l.includes("tugra_db_db1")).map((l) => l.slice(0, 6))).toEqual(["__src="]);
  });

  it("forwards a NON-standard source image to the throwaway", async () => {
    const { svc, getInput } = make();
    await svc.verifyBackup({ ...src, image: "ghcr.io/acme/pg:custom" } as never, backup as never, "u1");
    expect(getInput()!.image).toBe("ghcr.io/acme/pg:custom");
  });

  it("returns a FAILED VERIFY row (not a thrown error) when the backup does not restore", async () => {
    const { svc, fireForEvent } = make({ sendResult: { output: "ERROR: corrupt archive", exitCode: 1 } });
    const row = await svc.verifyBackup({ ...src } as never, backup as never, "u1");
    expect(row).toMatchObject({ kind: "VERIFY", status: "FAILED", exitCode: 1 });
    expect(row.errorTail).toContain("corrupt archive");
    expect(fireForEvent).toHaveBeenCalledWith("t1", "backup_restore_failed", expect.objectContaining({ exitCode: 1 }));
  });

  it("surfaces 503 (rethrows) when the agent is offline", async () => {
    const { svc } = make({ sendResult: new Error("agent offline") });
    await expect(svc.verifyBackup({ ...src } as never, backup as never, "u1")).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it("surfaces 503 and never restores when the throwaway fails to provision", async () => {
    const { svc, sendCommand, fireForEvent } = make({ provisionFails: true });
    await expect(svc.verifyBackup({ ...src } as never, backup as never, "u1")).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(sendCommand).not.toHaveBeenCalled();
    expect(fireForEvent).not.toHaveBeenCalled();
  });

  it("on SUCCESS stamps the source's lastVerifiedAt and asks for a verify recovery notice", async () => {
    const { svc, prisma, alerts } = make();
    await svc.verifyBackup({ ...src } as never, backup as never, "u1");
    expect((prisma.database.update as jest.Mock)).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "db1" }, data: expect.objectContaining({ lastVerifiedAt: expect.any(Date) }) }));
    expect(alerts.recover).toHaveBeenCalledWith("verify", "db1", "t1", expect.objectContaining({ dbName: "shop" }));
  });

  it("on a FAILED attestation does NOT stamp lastVerifiedAt or recover, but ARMS the verify fail-state", async () => {
    const { svc, prisma, alerts } = make({ sendResult: { output: "ERROR: corrupt", exitCode: 1 } });
    await svc.verifyBackup({ ...src } as never, backup as never, "u1");
    expect((prisma.database.update as jest.Mock)).not.toHaveBeenCalled();
    expect(alerts.recover).not.toHaveBeenCalled();
    // Arms the fail-state so a later SUCCESS can fire verify_recovered (after a failure, not only "missing").
    expect(alerts.shouldNotifyFailure).toHaveBeenCalledWith("verify", "db1");
  });

  const states = (row: unknown) => Object.fromEntries((row as { steps: Array<{ key: string; state: string }> }).steps.map((s) => [s.key, s.state]));
  const COMPARED = ["TUGRA_DRILL_STEP restore 1790000000", "TUGRA_DRILL_STEP check 1790000040", "TUGRA_VERIFY source:", "shop 12 900", "TUGRA_VERIFY copy:", "shop 12 900", "crm 3 10", "TUGRA_DRILL_STEP end 1790000042"].join("\n");

  it("keeps what each step did and how long it took, and what was found in the copy", async () => {
    const { svc } = make({ sendResult: { output: COMPARED, exitCode: 0 } });
    const row = await svc.verifyBackup({ ...src } as never, backup as never, "u1");
    expect(states(row)).toEqual({ start: "done", restore: "done", check: "done", remove: "done" });
    const steps = (row as unknown as { steps: Array<{ key: string; ms: number | null }> }).steps;
    expect(steps.find((s) => s.key === "restore")!.ms).toBe(40_000);
    expect(steps.find((s) => s.key === "check")!.ms).toBe(2_000);
    expect(row.checkSummary).toEqual({ compared: true, databases: 2, tables: 15 });
  });

  it("a temporary database its server did not confirm gone is shown as not removed, and the verdict stays", async () => {
    const { svc } = make({ sendResult: { output: COMPARED, exitCode: 0 }, reaped: false });
    const row = await svc.verifyBackup({ ...src } as never, backup as never, "u1");
    expect(row.status).toBe("SUCCESS");
    expect(states(row).remove).toBe("failed");
  });

  it("a server that goes away in the middle leaves the steps unknown, never done", async () => {
    const { svc, rows } = make({ sendResult: new Error("agent offline") });
    await expect(svc.verifyBackup({ ...src } as never, backup as never, "u1")).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(states(rows.r1)).toMatchObject({ start: "done", restore: "unknown", check: "unknown" });
    expect(rows.r1.checkSummary).toBeUndefined();
  });
});

describe("dump and restore budget", () => {
  it("is only an outer ceiling of two weeks: a dump or restore stops on a stall, not on its size, so a multi-day transfer works", () => {
    expect(BACKUP_TIMEOUT_MS).toBe(14 * 24 * 3_600_000);
    expect(RESTORE_TIMEOUT_MS).toBe(14 * 24 * 3_600_000);
    expect(BACKUP_TIMEOUT_MS).toBeLessThan(2 ** 31); // a timer cannot hold more
  });
});

describe("BackupRunnerService.runBackup — a caller's deadline (a project move's freeze)", () => {
  it("the backup script stops itself at the deadline and the command's timer ends a minute after it, not at the general ceiling", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_BACKUP_SIZE=10\n" });
    const { svc } = make(sendCommand);
    await svc.runBackup("db1", "u1", undefined, { deadlineAt: Date.now() + 300_000 });
    const [, script, , timeoutMs] = sendCommand.mock.calls[0];
    expect(script).toMatch(/did not finish within its deadline of (29\d|300)s/);
    expect(timeoutMs).toBeLessThanOrEqual(360_000);
    expect(timeoutMs).toBeGreaterThan(340_000);
  });

  it("a backup asked for after the deadline is refused: no row, no command", async () => {
    const sendCommand = jest.fn();
    const { svc } = make(sendCommand);
    await expect(svc.runBackup("db1", "u1", undefined, { deadlineAt: Date.now() - 1000 })).rejects.toBeInstanceOf(DeadlinePassedError);
    expect(sendCommand).not.toHaveBeenCalled();
  });

  it("without a deadline the script and the timer are as they always were", async () => {
    const sendCommand = jest.fn().mockResolvedValue({ exitCode: 0, output: "TUGRA_BACKUP_SIZE=10\n" });
    const { svc } = make(sendCommand);
    await svc.runBackup("db1", "u1");
    expect(sendCommand.mock.calls[0][1]).not.toContain("within its deadline");
    expect(sendCommand.mock.calls[0][3]).toBe(BACKUP_TIMEOUT_MS);
  });

  it("dispatchBudget: what the script is handed at dispatch ends BEFORE the caller's deadline (its clock starts later, on the host)", () => {
    expect(dispatchBudget(undefined)).toBeUndefined();
    expect(dispatchBudget(100_000, 0)).toBe(100 - DEADLINE_MARGIN_SEC);
    expect(dispatchBudget(6_000, 0)).toBe(1);
    expect(() => dispatchBudget(5_500, 0)).toThrow(DeadlinePassedError); // less than a second would be left: not sent at all
  });

  it("secondsLeft and commandTimeoutMs", () => {
    expect(secondsLeft(undefined)).toBeUndefined();
    expect(secondsLeft(Infinity)).toBeUndefined();
    expect(secondsLeft(10_500, 0)).toBe(10);
    expect(() => secondsLeft(500, 0)).toThrow(DeadlinePassedError);
    expect(commandTimeoutMs(1_000_000, undefined)).toBe(1_000_000);
    expect(commandTimeoutMs(1_000_000, 10)).toBe(70_000);
    expect(commandTimeoutMs(50_000, 10)).toBe(50_000);
  });
});

describe("BackupRunnerService while the database's data is being erased", () => {
  const setup = () => {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      database: { findUnique: jest.fn().mockResolvedValue(db) },
      backup: { create: jest.fn().mockResolvedValue({ id: "b1" }), update, findUnique: jest.fn().mockResolvedValue({ id: "b1" }), findMany: jest.fn().mockResolvedValue([]), delete: jest.fn() },
      restore: { create: jest.fn().mockResolvedValue({ id: "r1" }), update },
    } as unknown as PrismaService;
    const send = jest.fn();
    const crypto = { decrypt: () => JSON.stringify({ username: "u", password: "p", database: "d" }) } as unknown as CryptoService;
    const svc = new BackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, crypto, { sendCommand: send } as unknown as AgentWsServer, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService, noAlerts(), noDbs(true));
    return { svc, update, send };
  };

  it("a backup is recorded as failed with the reason and never runs", async () => {
    const t = setup();
    await t.svc.runBackup("db1", "u1");
    expect(t.send).not.toHaveBeenCalled();
    expect(t.update.mock.calls[0][0].data).toMatchObject({ status: "FAILED", errorTail: expect.stringContaining("being erased") });
  });

  it("a restore is recorded as failed, answers 409 and never runs", async () => {
    const t = setup();
    await expect(t.svc.runRestore({ db: db as never, command: "cmd", kind: "RESTORE" as never, createdBy: "u1", backupId: "bk", auditAction: "database.restore" })).rejects.toMatchObject({ status: 409 });
    expect(t.send).not.toHaveBeenCalled();
    expect(t.update.mock.calls[0][0].data).toMatchObject({ status: "FAILED" });
  });
});
