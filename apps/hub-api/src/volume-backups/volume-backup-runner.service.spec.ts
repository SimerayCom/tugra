import { VOLUME_BUSY_STOP_BACKUP, VOLUME_LOCK_UNAVAILABLE_BACKUP, VolumeBackupRunnerService } from "./volume-backup-runner.service";
import { PrismaService } from "../prisma/prisma.service";
import { AuditService } from "../audit/audit.service";
import { CryptoService } from "../crypto/crypto.service";
import { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { NotificationsService } from "../notifications/notifications.service";
import { BackupAlertsService } from "../backups/backup-alerts.service";
import { sized } from "../backups/size-fixture";

/** Alerts stub: every failure notifies (no throttle), no recovery. */
const noAlerts = () =>
  ({ shouldNotifyFailure: jest.fn().mockResolvedValue(true), recover: jest.fn().mockResolvedValue(false) }) as unknown as BackupAlertsService;

describe("VolumeBackupRunnerService.prune — per-backup destination", () => {
  it("never counts or prunes the rows of a pre-migration safety copy", async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = { volumeBackup: { findMany, delete: jest.fn() }, volumeBackupPolicy: { findMany: jest.fn().mockResolvedValue([]) } } as unknown as PrismaService;
    const svc = new VolumeBackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, {} as unknown as CryptoService, { sendCommand: jest.fn() } as unknown as AgentWsServer, { fireForEvent: jest.fn() } as unknown as NotificationsService, noAlerts());
    await svc.prune({ id: "app1", serverId: "s1", volumes: [{ name: "data" }], volumeBackupRetention: 1 } as never);
    expect(findMany.mock.calls[0][0].where).toMatchObject({ NOT: { createdBy: { startsWith: "migration-snapshot:" } } });
  });

  it("deletes each stale volume backup from its OWN destination", async () => {
    const rows = [
      { id: "keep", filename: "k", volumeName: "data", destinationId: "d0" },
      { id: "s1", filename: "f1", volumeName: "data", destinationId: "dA" },
      { id: "s2", filename: "f2", volumeName: "data", destinationId: "dB" },
    ];
    const del = jest.fn().mockResolvedValue({});
    const prisma = {
      volumeBackup: { findMany: jest.fn().mockResolvedValue(rows), delete: del },
      volumeBackupPolicy: { findMany: jest.fn().mockResolvedValue([]) },
      backupDestination: { findUnique: jest.fn().mockResolvedValue(null) }, // → LOCAL
    } as unknown as PrismaService;
    const svc = new VolumeBackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as unknown as CryptoService,
      { sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "" }) } as unknown as AgentWsServer,
      { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService,
      noAlerts(),
    );
    const spy = jest.spyOn(svc, "destinationSpecById");
    // one volume "data", retention 1 → keep newest, delete the two older from their own dests
    await svc.prune({ id: "app1", serverId: "s1", volumes: [{ name: "data" }], volumeBackupRetention: 1 } as never);
    expect(spy).toHaveBeenCalledWith("dA");
    expect(spy).toHaveBeenCalledWith("dB");
    expect(spy).not.toHaveBeenCalledWith("d0");
    expect(del).toHaveBeenCalledTimes(2);
  });
});

describe("VolumeBackupRunnerService.runBackup — aggregated notification", () => {
  const app = {
    id: "app1", name: "blog", teamId: "t1", serverId: "s1",
    volumes: [{ name: "data" }, { name: "cache" }],
    volumeBackupDestinationId: null, volumeBackupRetention: 7,
  };

  function make(sendCommand: jest.Mock) {
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      appMove: { findFirst: jest.fn().mockResolvedValue(null) }, // no live app move
      volumeBackup: {
        create: jest.fn().mockResolvedValue({ id: "vb" }),
        update: jest.fn().mockResolvedValue({}),
        findUnique: jest.fn().mockResolvedValue({ id: "vb", status: "SUCCESS" }),
        findMany: jest.fn().mockResolvedValue([]), // prune finds nothing to delete
        delete: jest.fn(),
      },
      volumeBackupPolicy: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const svc = new VolumeBackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as unknown as CryptoService,
      { sendCommand } as unknown as AgentWsServer,
      { fireForEvent } as unknown as NotificationsService,
      noAlerts(),
    );
    return { svc, fireForEvent };
  }

  it("a restore running on a volume: a scheduled run leaves that volume out, a manual one is refused before anything starts", async () => {
    const send = jest.fn(sized(10));
    const { svc } = make(send);
    let done!: () => void;
    const target = "tugra_appv_app1_data";
    const restoring = svc.whileOverwriting(app.serverId, target, app, () => new Promise<void>((r) => (done = r)));
    await expect(svc.whileOverwriting(app.serverId, target, app, async () => undefined)).rejects.toThrow(/already running for this volume/);
    await expect(svc.runBackup("app1", "u1")).rejects.toMatchObject({ response: { code: "volume_restore_running" } });
    expect(send).not.toHaveBeenCalled();
    await svc.runBackup("app1", "scheduler");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toContain("tugra_appv_app1_cache");
    done();
    await restoring;
    send.mockClear();
    await svc.runBackup("app1", "scheduler");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("fires volume_backup_success with the SUMMED, stringified size when every volume succeeds", async () => {
    const { svc, fireForEvent } = make(jest.fn(sized(1048576)));
    await svc.runBackup("app1", "u1");
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "volume_backup_success",
      expect.objectContaining({ appName: "blog", volumes: "2", sizeBytes: "2097152", failedVolumes: "" }),
    );
    const ctx = fireForEvent.mock.calls[0][2] as Record<string, unknown>;
    expect(typeof ctx.sizeBytes).toBe("string"); // BigInt would throw when the queue serializes
  });

  it("stops the containers for the copy only when the app asks for it (quiesce: stop)", async () => {
    const send = jest.fn(sized(1048576));
    const { svc } = make(send);
    await svc.runBackup("app1", "u1");
    expect(send.mock.calls.every((c) => !String(c[1]).includes("docker stop") && !String(c[1]).includes("TUGRA_QUIESCE stopped"))).toBe(true);
    Object.assign(app, { volumeBackupQuiesce: "stop" });
    try {
      const send2 = jest.fn(sized(1048576));
      const b = make(send2);
      await b.svc.runBackup("app1", "u1");
      expect(send2.mock.calls.length).toBeGreaterThan(0);
      expect(send2.mock.calls.every((c) => String(c[1]).includes("docker stop -t 30"))).toBe(true);
    } finally {
      delete (app as Record<string, unknown>).volumeBackupQuiesce;
    }
  });

  it("a failed stop-copy-start run is recovered on the hub with that run's own marker (the same run id), never another run's", async () => {
    Object.assign(app, { volumeBackupQuiesce: "stop" });
    try {
      const send = jest.fn(async (_s: string, script: string) => (script.includes("docker stop -t 30") ? { exitCode: 124, output: "killed at the timeout" } : { exitCode: 0, output: "" }));
      const { svc } = make(send);
      await svc.runBackup("app1", "u1");
      const marker = (script: string) => /\/([A-Za-z0-9_.-]+)\.([A-Za-z0-9_-]+)\.ids/.exec(script);
      const backups = send.mock.calls.filter((c) => String(c[1]).includes("docker stop -t 30"));
      expect(backups).toHaveLength(2); // data and cache, both failed
      for (const b of backups) {
        const run = marker(String(b[1]).split("\n").find((l) => l.includes("printf '%s\\n' \"$TUGRA_Q\" >")) ?? "");
        expect(run).toBeTruthy();
        const recovery = send.mock.calls.map((c) => String(c[1])).filter((sc) => sc.includes("\nf=") && !sc.includes("docker stop") && sc.includes(`/${run![1]}.`));
        expect(recovery).toHaveLength(1);
        expect(marker(recovery[0])![2]).toBe(run![2]);
      }
    } finally {
      delete (app as Record<string, unknown>).volumeBackupQuiesce;
    }
  });

  it("fires volume_backup_failed listing the failed volumes when any volume fails (size dropped)", async () => {
    // first volume OK, second exits non-zero → the run is reported as failed
    const send = jest
      .fn()
      .mockImplementationOnce(sized(1048576))
      .mockResolvedValueOnce({ exitCode: 1, output: "boom" });
    const { svc, fireForEvent } = make(send);
    await svc.runBackup("app1", "u1");
    expect(fireForEvent).toHaveBeenCalledWith(
      "t1",
      "volume_backup_failed",
      expect.objectContaining({ appName: "blog", volumes: "2", sizeBytes: "", failedVolumes: "cache" }),
    );
  });
});

describe("VolumeBackupRunnerService — persisted run outcome + throttle", () => {
  const app = {
    id: "app1", name: "blog", teamId: "t1", serverId: "s1",
    volumes: [{ name: "data" }, { name: "cache" }],
    volumeBackupDestinationId: null, volumeBackupRetention: 7,
  };
  function makeCapture(sendCommand: jest.Mock, alerts = noAlerts()) {
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      appMove: { findFirst: jest.fn().mockResolvedValue(null) }, // no live app move
      volumeBackup: {
        create: jest.fn().mockResolvedValue({ id: "vb" }),
        update,
        findUnique: jest.fn().mockResolvedValue({ id: "vb" }),
        findMany: jest.fn().mockResolvedValue([]),
        delete: jest.fn(),
      },
    } as unknown as PrismaService;
    const fireForEvent = jest.fn().mockResolvedValue(undefined);
    const svc = new VolumeBackupRunnerService(
      prisma,
      { log: jest.fn() } as unknown as AuditService,
      {} as unknown as CryptoService,
      { sendCommand } as unknown as AgentWsServer,
      { fireForEvent } as unknown as NotificationsService,
      alerts,
    );
    return { svc, update, fireForEvent, alerts };
  }

  describe("a run that stops the app has two results", () => {
    beforeEach(() => void Object.assign(app, { volumeBackupQuiesce: "stop" }));
    afterEach(() => void delete (app as Record<string, unknown>).volumeBackupQuiesce);
    const runIdOf = (script: string) => /\/tugra_appv_app1_data\.([A-Za-z0-9_-]+)\.ids/.exec(script)![1];
    /** The backup answers `backup`, the recovery that follows a failed one `recovery` (by the run's id). */
    const agent = (backup: { exitCode: number; output: string } | Error, recovery: ((id: string) => { exitCode: number; output: string }) | Error) =>
      jest.fn(async (_s: string, script: string) => {
        const [r, isBackup] = script.includes("docker stop -t 30") ? [backup, true] : [recovery, false];
        if (r instanceof Error) throw r;
        return isBackup ? (r as { exitCode: number; output: string }) : (r as (id: string) => { exitCode: number; output: string })(runIdOf(script));
      });
    const only = { only: ["data"] };

    it("the copy fails (2) and a container does not start (75): both are on the row, and the alert names the app that is down", async () => {
      const { svc, update, fireForEvent } = makeCapture(agent({ exitCode: 75, output: "TUGRA_QUIESCE stopped=1\nTUGRA_QUIESCE copy=2\nTUGRA_QUIESCE started=0\n" }, (id) => ({ exitCode: 0, output: `TUGRA_QUIESCE recovery incomplete run=${id}\n` })));
      await svc.runBackup("app1", "u1", only);
      expect(update.mock.calls.at(-1)![0].data).toMatchObject({ status: "FAILED", exitCode: 75, copyExitCode: 2, appRestart: "DOWN" });
      expect(fireForEvent).toHaveBeenCalledWith("t1", "volume_backup_failed", expect.objectContaining({ failedVolumes: "data", notStarted: "data" }));
    });

    it("the copy fails and the app is up again: the second result says so", async () => {
      const { svc, update } = makeCapture(agent({ exitCode: 2, output: "TUGRA_QUIESCE stopped=1\nTUGRA_QUIESCE copy=2\nTUGRA_QUIESCE started=1\n" }, () => ({ exitCode: 0, output: "" })));
      await svc.runBackup("app1", "u1", only);
      expect(update.mock.calls.at(-1)![0].data).toMatchObject({ exitCode: 2, copyExitCode: 2, appRestart: "STARTED" });
    });

    it("the run is written down before it is sent; when the connection is lost it stays open for a later look", async () => {
      const lost = new Error("agent disconnected");
      const { svc, update, create, send } = (() => {
        const s = agent(lost, lost);
        const c = makeCapture(s);
        return { ...c, send: s, create: (c.svc as unknown as { prisma: { volumeBackup: { create: jest.Mock } } }).prisma.volumeBackup.create };
      })();
      await svc.runBackup("app1", "u1", only);
      expect(create.mock.calls[0][0].data).toMatchObject({ appRestart: "WAITING", runServerId: "s1", runVolume: "tugra_appv_app1_data", runId: runIdOf(String(send.mock.calls[0][1])) });
      expect(create.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
      expect(update.mock.calls.at(-1)![0].data).toMatchObject({ status: "FAILED", appRestart: "WAITING" });
    });

    it("a run that ended before it stopped anything has no second result, and nothing is sent after it", async () => {
      const send = agent({ exitCode: 76, output: "TUGRA_VOLUME_BUSY: x" }, () => ({ exitCode: 0, output: "" }));
      const { svc, update } = makeCapture(send);
      await svc.runBackup("app1", "u1", only);
      expect(send).toHaveBeenCalledTimes(1);
      expect(update.mock.calls.at(-1)![0].data).toMatchObject({ exitCode: 76, appRestart: null, runId: null });
    });

    it("a good backup that could not start what an EARLIER run left stopped does not close that: the earlier row is DOWN, or this one keeps it", async () => {
      const good = () => agent({ exitCode: 0, output: "TUGRA_QUIESCE recovery incomplete run=earlier1\nTUGRA_QUIESCE stopped=1\nTUGRA_QUIESCE copy=0\nTUGRA_QUIESCE started=1\n" }, () => ({ exitCode: 0, output: "" }));
      const withRows = (count: number) => {
        const c = makeCapture(good());
        const updateMany = jest.fn().mockResolvedValue({ count });
        Object.assign((c.svc as unknown as { prisma: { volumeBackup: object } }).prisma.volumeBackup, { updateMany });
        return { ...c, updateMany };
      };
      const known = withRows(1);
      await known.svc.runBackup("app1", "u1", only);
      expect(known.updateMany).toHaveBeenCalledWith({ where: { runId: "earlier1", runServerId: "s1" }, data: { appRestart: "DOWN" } });
      expect(known.update.mock.calls.at(-1)![0].data).toMatchObject({ status: "SUCCESS", copyExitCode: 0, appRestart: "STARTED" });
      const unknown = withRows(0);
      await unknown.svc.runBackup("app1", "u1", only);
      expect(unknown.update.mock.calls.at(-1)![0].data).toMatchObject({ status: "SUCCESS", appRestart: "DOWN", runId: "earlier1", runServerId: "s1" });
    });
  });

  it("a run with no room for the local copy says how much it needs, and that the app was not stopped", async () => {
    Object.assign(app, { volumeBackupQuiesce: "snapshot" });
    try {
      const { svc, update } = makeCapture(jest.fn().mockResolvedValue({ exitCode: 74, output: "TUGRA_VOLUME_NO_SPACE need_kb=3145728 free_kb=2097152" }));
      await svc.runBackup("app1", "u1");
      const tail = JSON.stringify(update.mock.calls);
      expect(tail).toContain("needs 4.0 GB and 2.0 GB is free");
      expect(tail).toContain("the app was not stopped");
    } finally {
      delete (app as Record<string, unknown>).volumeBackupQuiesce;
    }
  });

  it("a backup the host refused because the volume is being restored is FAILED and says why", async () => {
    const { svc, update } = makeCapture(jest.fn().mockResolvedValue({ exitCode: 76, output: "TUGRA_VOLUME_BUSY: a restore or import is running on it" }));
    await svc.runBackup("app1", "u1");
    expect(update.mock.calls[0][0].data).toMatchObject({ status: "FAILED", exitCode: 76, errorTail: expect.stringMatching(/a restore or import is running on this volume: it was not backed up/) });
  });

  it("a stopping backup that met another run, or a server that cannot lock, is FAILED and tells why", async () => {
    Object.assign(app, { volumeBackupQuiesce: "stop" });
    try {
      const busy = makeCapture(jest.fn().mockResolvedValue({ exitCode: 76, output: "TUGRA_VOLUME_BUSY: x" }));
      await busy.svc.runBackup("app1", "u1");
      expect(busy.update.mock.calls[0][0].data).toMatchObject({ status: "FAILED", exitCode: 76, errorTail: VOLUME_BUSY_STOP_BACKUP });
      const none = makeCapture(jest.fn().mockResolvedValue({ exitCode: 73, output: "TUGRA_VOLUME_LOCK_UNAVAILABLE: x" }));
      await none.svc.runBackup("app1", "u1");
      expect(none.update.mock.calls[0][0].data).toMatchObject({ status: "FAILED", exitCode: 73, errorTail: VOLUME_LOCK_UNAVAILABLE_BACKUP });
    } finally {
      delete (app as Record<string, unknown>).volumeBackupQuiesce;
    }
  });

  it("two stopping backups of one app: a scheduled one waits for the first to end, a manual one is refused; live copies do not wait", async () => {
    const tick = () => new Promise((r) => setImmediate(r));
    const open: (() => void)[] = [];
    const send = jest.fn(async (...a: Parameters<ReturnType<typeof sized>>) => {
      await new Promise<void>((r) => open.push(r));
      return sized(10)(...a);
    });
    Object.assign(app, { volumeBackupQuiesce: "stop" });
    try {
      const { svc } = makeCapture(send as never);
      const first = svc.runBackup("app1", "scheduler", { only: ["data"] });
      await tick();
      const second = svc.runBackup("app1", "scheduler", { only: ["cache"] });
      await tick();
      expect(send).toHaveBeenCalledTimes(1);
      await expect(svc.runBackup("app1", "u1")).rejects.toMatchObject({ response: { code: "volume_backup_running" } });
      open.shift()!();
      await first;
      await tick();
      expect(send).toHaveBeenCalledTimes(2);
      open.shift()!();
      await second;
      // nothing is left behind: a manual run is welcome again
      const third = svc.runBackup("app1", "u1", { only: ["data"] });
      await tick();
      expect(send).toHaveBeenCalledTimes(3);
      open.shift()!();
      await third;
    } finally {
      delete (app as Record<string, unknown>).volumeBackupQuiesce;
    }
    const live = makeCapture(send as never);
    send.mockClear();
    const both = [live.svc.runBackup("app1", "scheduler", { only: ["data"] }), live.svc.runBackup("app1", "scheduler", { only: ["cache"] })];
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    for (const go of open.splice(0)) go();
    await Promise.all(both);
  });

  it("SUCCESS volume whose output was cut: measured again (in the volume backups' folder), and when that fails the row says why", async () => {
    const cut = { exitCode: 0, output: "noise\n…(truncated)" };
    const send = jest.fn().mockResolvedValueOnce(cut).mockImplementationOnce(sized(4096)).mockResolvedValueOnce(cut).mockResolvedValueOnce({ exitCode: 1, output: "" });
    const { svc, update } = makeCapture(send);
    await svc.runBackup("app1", "u1");
    expect(update.mock.calls[0][0].data).toMatchObject({ status: "SUCCESS", sizeBytes: 4096n, sizeNote: null });
    expect(String(send.mock.calls[1][1])).toContain("/etc/tugra/volume-backups/app1/data/");
    expect(update.mock.calls[1][0].data).toMatchObject({ status: "SUCCESS", sizeBytes: null, sizeNote: "output_cut" });
  });

  it("FAILED volume: persists scrubbed errorTail + exitCode + durationMs; SUCCESS volume persists durationMs only", async () => {
    const { svc, update } = makeCapture(
      jest
        .fn()
        .mockImplementationOnce(sized(512))
        .mockResolvedValueOnce({ exitCode: 2, output: "tar: write error\nmc: <ERROR> postgres://AKIA1234:sekretkey99@s3/b" }),
    );
    await svc.runBackup("app1", "u1");
    const ok = update.mock.calls[0][0].data;
    expect(ok.status).toBe("SUCCESS");
    expect(ok.errorTail).toBeNull();
    expect(ok.exitCode).toBe(0);
    expect(typeof ok.durationMs).toBe("number");
    const bad = update.mock.calls[1][0].data;
    expect(bad.status).toBe("FAILED");
    expect(bad.exitCode).toBe(2);
    expect(bad.errorTail).toContain("tar: write error");
    expect(bad.errorTail).not.toContain("sekretkey99"); // URI userinfo redacted
    expect(typeof bad.durationMs).toBe("number");
  });

  it("FAILED (agent throws): errorTail from the error, durationMs set", async () => {
    const { svc, update } = makeCapture(jest.fn().mockRejectedValue(new Error("agent offline")));
    await svc.runBackup("app1", "u1");
    const data = update.mock.calls[0][0].data;
    expect(data.status).toBe("FAILED");
    expect(data.errorTail).toContain("agent offline");
    expect(typeof data.durationMs).toBe("number");
  });

  it("throttled failure → no volume_backup_failed; success → recovery requested", async () => {
    const alerts = { shouldNotifyFailure: jest.fn().mockResolvedValue(false), recover: jest.fn() } as unknown as BackupAlertsService;
    const bad = makeCapture(jest.fn().mockResolvedValue({ exitCode: 1, output: "x" }), alerts);
    await bad.svc.runBackup("app1", "u1");
    expect(alerts.shouldNotifyFailure).toHaveBeenCalledWith("volume", "app1");
    expect(bad.fireForEvent).not.toHaveBeenCalled();
    expect(alerts.recover).not.toHaveBeenCalled();
    const ok = makeCapture(jest.fn(sized(1)));
    await ok.svc.runBackup("app1", "u1");
    expect(ok.alerts.recover).toHaveBeenCalledWith("volume", "app1", "t1", expect.objectContaining({ appName: "blog" }));
  });
});

describe("VolumeBackupRunnerService.runBackup — app move", () => {
  const app = { id: "app1", name: "blog", teamId: "t1", serverId: "s1", volumes: [{ name: "data" }], volumeBackupDestinationId: null, volumeBackupRetention: 7 };
  function make(move: unknown) {
    const sendCommand = jest.fn(sized(1));
    const prisma = { application: { findUnique: jest.fn().mockResolvedValue(app) }, appMove: { findFirst: jest.fn().mockResolvedValue(move) }, volumeBackup: { create: jest.fn(), update: jest.fn(), findUnique: jest.fn(), findMany: jest.fn().mockResolvedValue([]), delete: jest.fn() } } as unknown as PrismaService;
    const svc = new VolumeBackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, {} as unknown as CryptoService, { sendCommand } as unknown as AgentWsServer, { fireForEvent: jest.fn() } as unknown as NotificationsService, noAlerts());
    return { svc, sendCommand, prisma };
  }

  it("the SCHEDULED run skips an app with a live move (no row, no command); the next tick runs normally", async () => {
    const t = make({ id: "mv1", phase: "TRANSFERRING" });
    expect(await t.svc.runBackup("app1")).toEqual([]);
    expect(t.sendCommand).not.toHaveBeenCalled();
    expect(t.prisma.volumeBackup.create as jest.Mock).not.toHaveBeenCalled();
  });

  it("a MANUAL run is told why (409 app_move_in_progress)", async () => {
    const t = make({ id: "mv1", phase: "STOPPING_SOURCE" });
    await expect(t.svc.runBackup("app1", "u1")).rejects.toMatchObject({ response: expect.objectContaining({ code: "app_move_in_progress" }) });
    expect(t.sendCommand).not.toHaveBeenCalled();
  });
});

describe("VolumeBackupRunnerService: a compose app's named volumes are backed up when the owner opts in", () => {
  const COMPOSE = [
    "services:",
    "  db:",
    "    image: postgres:16",
    "    volumes: [\"pgdata:/var/lib/postgresql/data\"]",
    "  web:",
    "    image: app:1",
    "    volumes: [\"uploads:/app/uploads\", \"shared:/shared\", \"./conf:/conf\"]",
    "volumes:",
    "  pgdata: {}",
    "  uploads:",
    "    name: postiz_uploads",
    "  shared:",
    "    external: true",
    "",
  ].join("\n");
  const app = { id: "app2", name: "stack", teamId: "t1", serverId: "s1", source: "COMPOSE", composeFile: COMPOSE, volumes: [], volumeBackupDestinationId: null, volumeBackupRetention: 7 };

  /** The owner's choice: an enabled per-volume policy for each named volume (a compose volume is only backed up once chosen). */
  const chosen = (...names: string[]) => names.map((volumeName) => ({ appId: "app2", volumeName, enabled: true, cron: null, intervalHours: null }));

  function make(row: Record<string, unknown>, policies: unknown[] = []) {
    const sendCommand = jest.fn(sized(1024));
    const create = jest.fn().mockResolvedValue({ id: "vb" });
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(row) },
      appMove: { findFirst: jest.fn().mockResolvedValue(null) },
      volumeBackup: { create, update: jest.fn().mockResolvedValue({}), findUnique: jest.fn().mockResolvedValue({ id: "vb", status: "SUCCESS" }), findMany: jest.fn().mockResolvedValue([]), delete: jest.fn() },
      volumeBackupPolicy: { findMany: jest.fn().mockResolvedValue(policies) },
    } as unknown as PrismaService;
    const svc = new VolumeBackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, {} as unknown as CryptoService, { sendCommand } as unknown as AgentWsServer, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService, noAlerts());
    return { svc, sendCommand, create };
  }

  it("an existing compose app with backups on and nothing chosen backs up no volume after the upgrade", async () => {
    const { svc, sendCommand, create } = make(app);
    await svc.runBackup("app2", "u1");
    expect(create).not.toHaveBeenCalled();
    expect(sendCommand).not.toHaveBeenCalled();
    // a policy the owner switched off is a choice out, not in
    const off = make(app, [{ ...chosen("pgdata")[0], enabled: false }]);
    await off.svc.runBackup("app2", "u1");
    expect(off.create).not.toHaveBeenCalled();
  });

  it("only the volumes the owner opted into are backed up, under their real docker name; never an external one or a bind mount", async () => {
    const { svc, sendCommand, create } = make(app, chosen("pgdata", "uploads", "shared"));
    await svc.runBackup("app2", "u1");
    expect(create.mock.calls.map((c) => (c[0] as { data: { volumeName: string } }).data.volumeName).sort()).toEqual(["pgdata", "uploads"]);
    const scripts = sendCommand.mock.calls.map((c) => String(c[1]));
    expect(scripts.some((sc) => sc.includes("tugra_app2_pgdata"))).toBe(true); // a Tugra compose project's volume
    expect(scripts.some((sc) => sc.includes("postiz_uploads"))).toBe(true); // an explicit name: is used as it is
    expect(scripts.some((sc) => sc.includes("shared"))).toBe(false); // external: another stack's, never taken, even when named by a policy
    expect(scripts.some((sc) => sc.includes("tugra_appv_app2"))).toBe(false); // never the plain app's naming
  });

  it("an opted-in volume is backed up and its sibling that was not chosen is left alone", async () => {
    const { svc, create } = make(app, chosen("uploads"));
    await svc.runBackup("app2", "u1");
    expect(create.mock.calls.map((c) => (c[0] as { data: { volumeName: string } }).data.volumeName)).toEqual(["uploads"]);
  });

  it("a database dump needs no volume choice: it is its own explicit setting", async () => {
    const dumps = [{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }];
    const { svc, create } = make({ ...app, composeDumps: dumps });
    await svc.runBackup("app2", "u1");
    expect(create.mock.calls.map((c) => (c[0] as { data: { volumeName: string } }).data.volumeName)).toEqual(["dump-db"]);
  });

  it("a database dump is run in its service's container and stored as its own item, with a .dump file", async () => {
    const dumps = [{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }];
    const { svc, sendCommand, create } = make({ ...app, composeDumps: dumps });
    await svc.runBackup("app2", "u1");
    const row = create.mock.calls.map((c) => (c[0] as { data: { volumeName: string; filename: string } }).data).find((d) => d.volumeName === "dump-db")!;
    expect(row.filename).toMatch(/\.dump\.gz$/);
    const sc = sendCommand.mock.calls.map((c) => String(c[1])).find((x) => x.includes("docker exec"))!;
    expect(sc).toContain("label=com.docker.compose.project=tugra_app2");
    expect(sc).toContain("label=com.docker.compose.service=db");
    expect(sc).toContain("pg_dumpall -U postgres");
  });

  it("an adopted stack's volumes carry its own project name", async () => {
    const { svc, sendCommand } = make({ ...app, composeAdopt: { v: 1, project: "temporal", workingDir: "/opt/temporal", files: [{ path: "/opt/temporal/docker-compose.yml", sha256: "a".repeat(64), bytes: 10 }], services: [], adoptedAt: "2026-12-01T00:00:00Z" } }, chosen("pgdata"));
    await svc.runBackup("app2", "u1");
    expect(sendCommand.mock.calls.map((c) => String(c[1])).some((sc) => sc.includes("temporal_pgdata"))).toBe(true);
  });

  it("a plain app keeps its declared volumes and their naming", async () => {
    const { svc, sendCommand } = make({ ...app, source: "IMAGE", composeFile: null, volumes: [{ name: "data", path: "/data" }] });
    await svc.runBackup("app2", "u1");
    expect(sendCommand.mock.calls.map((c) => String(c[1])).some((sc) => sc.includes("tugra_appv_app2_data"))).toBe(true);
  });
});

describe("VolumeBackupRunnerService: the backup runs where the data is, and lost data never costs the earlier backups", () => {
  const base = { id: "app1", name: "blog", teamId: "t1", serverId: "s1", volumes: [{ name: "data" }], volumeBackupDestinationId: null, volumeBackupRetention: 1 };
  type Row = Record<string, unknown>;
  function make(app: Row, send: jest.Mock, rows: Row[] = []) {
    const matches = (b: Row, w: Row) => (!w.status || b.status === w.status) && (!w.volumeName || b.volumeName === w.volumeName);
    const volumeBackup = {
      create: jest.fn().mockResolvedValue({ id: "vb" }),
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue({ id: "vb" }),
      findMany: jest.fn(async (q: { where: Row }) => rows.filter((b) => matches(b, q.where))),
      delete: jest.fn().mockResolvedValue({}),
    };
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      appMove: { findFirst: jest.fn().mockResolvedValue(null) },
      volumeBackup,
      volumeBackupPolicy: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const svc = new VolumeBackupRunnerService(prisma, { log: jest.fn() } as unknown as AuditService, {} as unknown as CryptoService, { sendCommand: send } as unknown as AgentWsServer, { fireForEvent: jest.fn().mockResolvedValue(undefined) } as unknown as NotificationsService, noAlerts());
    return { svc, volumeBackup };
  }
  const row = (id: string, day: number, over: Row = {}): Row => ({ id, volumeName: "data", filename: `${id}.tar.gz`, status: "SUCCESS", sizeBytes: 5000n, emptyVolume: null, destinationId: null, hostServerId: null, exitCode: 0, createdAt: new Date(2026, 0, day), ...over });
  const clustered = { ...base, clusterId: "c1", constraintServerId: "s2" };

  it("a clustered app's volume is copied on the server it is kept on, and its row says where the file is", async () => {
    const send = jest.fn(sized(1000, "TUGRA_VOLUME_CONTENT=files\n"));
    const t = make(clustered, send);
    await t.svc.runBackup("app1", "u1");
    expect(send.mock.calls.length).toBeGreaterThan(0);
    expect(send.mock.calls.every((c) => c[0] === "s2")).toBe(true);
    expect(t.volumeBackup.create.mock.calls[0][0].data.hostServerId).toBe("s2");
    expect(t.volumeBackup.update.mock.calls[0][0].data).toMatchObject({ status: "SUCCESS", emptyVolume: false });
    const plain = make(base, jest.fn(sized(1000)));
    await plain.svc.runBackup("app1", "u1");
    expect(plain.volumeBackup.create.mock.calls[0][0].data).not.toHaveProperty("hostServerId");
  });

  it("no recorded server: a manual run is told, a scheduled one is a failed backup; no server is asked", async () => {
    const send = jest.fn(sized(1000));
    const t = make({ ...clustered, constraintServerId: null }, send);
    await expect(t.svc.runBackup("app1", "u1")).rejects.toMatchObject({ response: { code: "data_server_unknown" } });
    expect(t.volumeBackup.create).not.toHaveBeenCalled();
    await t.svc.runBackup("app1", "scheduler");
    expect(send).not.toHaveBeenCalled();
    expect(t.volumeBackup.update.mock.calls[0][0].data).toMatchObject({ status: "FAILED", exitCode: 77 });
  });

  it("a clustered app is not stopped for the copy (swarm would start a second one on the same volume)", async () => {
    const send = jest.fn(sized(1000));
    await make({ ...clustered, volumeBackupQuiesce: "stop" }, send).svc.runBackup("app1", "u1");
    expect(send.mock.calls.some((c) => String(c[1]).includes("docker stop"))).toBe(false);
  });

  it("nor for a local copy: it is copied as it runs, and a failed run has nothing to start again", async () => {
    const send = jest.fn(async () => ({ exitCode: 1, output: "" }));
    await make({ ...clustered, volumeBackupQuiesce: "snapshot" }, send as never).svc.runBackup("app1", "u1");
    const sent = (send.mock.calls as unknown as [string, string][]).map((c) => c[1]);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some((c) => c.includes("docker stop") || c.includes("tugra_volcopy_"))).toBe(false);
    expect(sent.some((c) => c.startsWith("set -e\nf="))).toBe(false); // no recovery either
  });

  it("an empty volume is an error only when an earlier backup of it has files", async () => {
    const script = async (rows: Row[]) => {
      const send = jest.fn(sized(1000));
      await make(base, send, rows).svc.runBackup("app1", "u1");
      return String(send.mock.calls[0][1]);
    };
    expect(await script([row("a", 1)])).toContain("TUGRA_VOLUME_EMPTY");
    expect(await script([row("a", 1, { emptyVolume: false, sizeBytes: 90n })])).toContain("TUGRA_VOLUME_EMPTY");
    expect(await script([])).not.toContain("TUGRA_VOLUME_EMPTY");
    expect(await script([row("a", 1, { emptyVolume: true })])).not.toContain("TUGRA_VOLUME_EMPTY");
    expect(await script([row("a", 1, { sizeBytes: 94n })])).not.toContain("TUGRA_VOLUME_EMPTY"); // an older row, the size of an empty archive
  });

  it("after a run that found no data, nothing of that volume is pruned; a newer good backup ends that", async () => {
    const good = [row("b", 3), row("a", 2)];
    for (const exitCode of [77, 79]) {
      const t = make(base, jest.fn(), [...good, row("f", 4, { status: "FAILED", exitCode })]);
      await t.svc.prune(base as never);
      expect(t.volumeBackup.delete).not.toHaveBeenCalled();
    }
    const other = make(base, jest.fn().mockResolvedValue({ exitCode: 0, output: "" }), [...good, row("f", 4, { status: "FAILED", exitCode: 1 })]);
    await other.svc.prune(base as never);
    expect(other.volumeBackup.delete).toHaveBeenCalledWith({ where: { id: "a" } });
    const again = make(base, jest.fn().mockResolvedValue({ exitCode: 0, output: "" }), [row("c", 5), ...good, row("f", 4, { status: "FAILED", exitCode: 77 })]);
    await again.svc.prune(base as never);
    expect(again.volumeBackup.delete).toHaveBeenCalledTimes(2);
  });

  it("an old backup's file is removed on the server that has it", async () => {
    const send = jest.fn().mockResolvedValue({ exitCode: 0, output: "" });
    const t = make(clustered, send, [row("c", 5, { hostServerId: "s2" }), row("b", 3, { hostServerId: "s2" }), row("a", 2)]);
    await t.svc.prune(clustered as never);
    expect(send.mock.calls.map((c) => c[0])).toEqual(["s2", "s1"]);
  });
});

describe("the backup time limit and the stale-marker age", () => {
  it("a run is always killed long before its marker could be taken for a stale one (with the agent's own slack on top)", () => {
    const { BACKUP_TIMEOUT_MS } = jest.requireActual("./volume-backup-runner.service") as typeof import("./volume-backup-runner.service");
    const { QUIESCE_STALE_MIN } = jest.requireActual("./volume-backup-script") as typeof import("./volume-backup-script");
    expect(BACKUP_TIMEOUT_MS + 60_000).toBeLessThan(QUIESCE_STALE_MIN * 60_000);
  });
});
