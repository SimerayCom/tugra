import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, NotFoundException } from "@nestjs/common";
import { VolumeBackupsService } from "./volume-backups.service";
import { RestoreStillOutException } from "../backups/restore-commands.service";
import type { PrismaService } from "../prisma/prisma.service";
import type { TeamAccessService } from "../common/team-access.service";
import type { AuditService } from "../audit/audit.service";
import type { AgentWsServer } from "../agent-gateway/agent-ws.server";
import { VolumeBackupRunnerService } from "./volume-backup-runner.service";
import type { VolumeBackupSchedulerService } from "./volume-backups.scheduler.service";
import type { BackupAlertsService } from "../backups/backup-alerts.service";

const fakeAlerts = { onScheduleChanged: jest.fn().mockResolvedValue(undefined) } as unknown as BackupAlertsService;

function make(opts: { app?: Record<string, unknown> | null; requirePermThrows?: boolean } = {}) {
  const app =
    opts.app === undefined
      ? { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", volumes: [{ name: "data", path: "/data" }] }
      : opts.app;

  const prisma = {
    application: { findUnique: jest.fn().mockResolvedValue(app) },
    appMove: { findFirst: jest.fn().mockResolvedValue(null) }, // no live app move
  } as unknown as PrismaService;

  const access = {
    requirePermission: opts.requirePermThrows
      ? jest.fn().mockRejectedValue(new ForbiddenException("nope"))
      : jest.fn().mockResolvedValue(undefined),
    teamRole: jest.fn().mockResolvedValue("OWNER"),
    requireResourceAccess: jest.fn().mockResolvedValue(undefined),
  } as unknown as TeamAccessService;

  const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
  const agentWs = { sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "" }) } as unknown as AgentWsServer;
  const runner = { whileOverwriting: passThrough } as unknown as VolumeBackupRunnerService;
  const scheduler = {} as unknown as VolumeBackupSchedulerService;

  const service = new VolumeBackupsService(prisma, access, audit, agentWs, runner, scheduler, fakeAlerts);
  return { service, prisma, access, audit, agentWs };
}

const input = { volumeName: "data", url: "https://x.example/dump.tar.gz", gzip: true, encrypted: false } as const;

/** The runner's one-restore-per-volume guard, not under test here. */
const passThrough = (_server: string, _target: string, _app: unknown, fn: () => Promise<unknown>) => fn();

describe("VolumeBackupsService.importFromUrl", () => {
  it("requires the backups permission — nothing is dispatched otherwise", async () => {
    const t = make({ requirePermThrows: true });
    await expect(t.service.importFromUrl("u1", "a1", { ...input })).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("404s when the app does not exist", async () => {
    const t = make({ app: null });
    await expect(t.service.importFromUrl("u1", "a1", { ...input })).rejects.toBeInstanceOf(NotFoundException);
  });

  it("rejects a volume the app does not declare (no arbitrary-volume write)", async () => {
    const t = make();
    await expect(
      t.service.importFromUrl("u1", "a1", { ...input, volumeName: "secrets" }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("a compose app imports into one of its own named volumes (its real docker name), never an external one", async () => {
    const compose = "services:\n  db:\n    image: postgres:16\n    volumes: [\"pgdata:/data\"]\nvolumes:\n  pgdata: {}\n  shared:\n    external: true\n";
    const t = make({ app: { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", source: "COMPOSE", composeFile: compose, volumes: [] } });
    await t.service.importFromUrl("u1", "a1", { ...input, volumeName: "pgdata" });
    expect(String((t.agentWs.sendCommand as jest.Mock).mock.calls[0][1])).toContain("tugra_a1_pgdata");
    await expect(t.service.importFromUrl("u1", "a1", { ...input, volumeName: "shared" })).rejects.toBeInstanceOf(BadRequestException);
    expect(t.agentWs.sendCommand).toHaveBeenCalledTimes(1);
  });

  it("a database dump item is never an import target (it has no volume)", async () => {
    const app = { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", source: "COMPOSE", composeFile: "services:\n  db:\n    image: postgres:16\n", volumes: [], composeDumps: [{ service: "db", dump: "pg_dumpall", restore: "psql" }] };
    const t = make({ app });
    await expect(t.service.importFromUrl("u1", "a1", { ...input, volumeName: "dump-db" })).rejects.toBeInstanceOf(BadRequestException);
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("dispatches the import for the app's docker volume under the 'backup' capability + audits", async () => {
    const t = make();
    await t.service.importFromUrl("u1", "a1", { ...input });
    const [serverId, cmd, cap] = (t.agentWs.sendCommand as jest.Mock).mock.calls[0];
    expect(serverId).toBe("s1");
    expect(cap).toBe("backup");
    expect(cmd).toContain("tugra_appv_a1_data"); // appVolumeName(app, "data")
    expect(cmd).toContain("curl -fsSL --proto '=https,http' --proto-redir '=https,http' --max-redirs 5 'https://x.example/dump.tar.gz'");
    expect(t.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: "app.volume_import", meta: { volumeName: "data" } }),
    );
  });

  it("passes the encryption key through for an encrypted import", async () => {
    const t = make();
    await t.service.importFromUrl("u1", "a1", { ...input, encrypted: true, encryptionKey: "pass", url: "https://x/e.gpg" });
    const cmd = (t.agentWs.sendCommand as jest.Mock).mock.calls[0][1];
    expect(cmd).toContain("gpg --batch --yes --passphrase-fd 3 --decrypt 3<<<\"${TUGRA_GPG_KEY:?the backup passphrase is not set}\"");
  });

  it("is recorded as a followed run of its own volume", async () => {
    const t = make();
    const track = jest.fn((_of: unknown, work: (r: { start: jest.Mock; end: jest.Mock }) => Promise<unknown>) => work({ start: jest.fn(), end: jest.fn() }));
    const service = new VolumeBackupsService(t.prisma, t.access, t.audit, t.agentWs, { whileOverwriting: passThrough } as unknown as VolumeBackupRunnerService, {} as VolumeBackupSchedulerService, fakeAlerts, undefined, { track } as never);
    await service.importFromUrl("u1", "a1", { ...input });
    expect(track.mock.calls[0][0]).toEqual({ kind: "volume.import", userId: "u1", teamId: "t1", items: [{ id: "data", name: "data" }] });
    expect(t.agentWs.sendCommand).toHaveBeenCalledTimes(1);
  });

  it("throws (no false success) when the agent import command exits non-zero", async () => {
    const t = make();
    (t.agentWs.sendCommand as jest.Mock).mockResolvedValue({ exitCode: 1, output: "curl: (22) 404" });
    await expect(t.service.importFromUrl("u1", "a1", { ...input })).rejects.toBeInstanceOf(BadGatewayException);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_import_failed" }));
    expect(t.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_import" }));
  });
});

describe("VolumeBackupsService.restore", () => {
  type Send = { exitCode: number; output: string };
  function setup(
    opts: { send?: Send; sendImpl?: () => Promise<Send>; backup?: Record<string, unknown> | null; requirePermThrows?: boolean; app?: Record<string, unknown> } = {},
  ) {
    const app = opts.app ?? { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", volumes: [{ name: "data", path: "/data" }] };
    const backup = opts.backup === undefined ? { id: "vb1", appId: "a1", volumeName: "data", filename: "20260101.tar.gz", destinationId: null } : opts.backup;
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      appMove: { findFirst: jest.fn().mockResolvedValue(null) }, // no live app move
      volumeBackup: { findFirst: jest.fn().mockResolvedValue(backup) },
    } as unknown as PrismaService;
    const access = {
      requirePermission: opts.requirePermThrows ? jest.fn().mockRejectedValue(new ForbiddenException("nope")) : jest.fn().mockResolvedValue(undefined),
      teamRole: jest.fn().mockResolvedValue("OWNER"),
      requireResourceAccess: jest.fn().mockResolvedValue(undefined),
    } as unknown as TeamAccessService;
    const sendCommand = opts.sendImpl ? jest.fn(opts.sendImpl) : jest.fn().mockResolvedValue(opts.send ?? { exitCode: 0, output: "TUGRA_RESTORE_OK" });
    const agentWs = { sendCommand } as unknown as AgentWsServer;
    // the real runner's guard, so two restores of one volume meet it
    const runner = Object.assign(new VolumeBackupRunnerService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never), {
      destinationSpecById: jest.fn().mockResolvedValue({ type: "LOCAL", encryption: { enabled: false, key: "" } }),
    });
    const service = new VolumeBackupsService(prisma, access, audit, agentWs, runner, {} as unknown as VolumeBackupSchedulerService, fakeAlerts);
    return { service, agentWs, audit };
  }

  it("an overwrite whose rollback also failed (70) says the app was left stopped and where the old data is", async () => {
    const t = setup({ send: { exitCode: 70, output: "TUGRA_RESTORE_RECOVERY_REQUIRED\nTUGRA_QUIESCE left stopped" } });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow(/could not roll back, so the app's containers that use the volume were left stopped\. Recover the volume from docker volume tugra_restore_rb_/);
  });

  it("the volume is in use by a backup (76): 409, nothing was changed, never 'uncertain'", async () => {
    const t = setup({ send: { exitCode: 76, output: "TUGRA_VOLUME_BUSY: a backup, restore or import is running on it" } });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toMatchObject({ status: 409, response: { code: "volume_busy", message: expect.stringMatching(/nothing was changed/) } });
  });

  it("restored but a stopped container did not start again (75): says so, never 'failed' or 'uncertain'", async () => {
    const t = setup({ send: { exitCode: 75, output: "TUGRA_RESTORE_OK\nTUGRA_QUIESCE started=0\nTUGRA: a container stopped for the backup did not start again" } });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow(/the volume was restored, but a container of the app that was stopped for it did not start again/);
  });

  it("a restore whose answer is lost is not undone at once (it may still run): a stale-marker scan of the volume follows after the stale age", async () => {
    jest.useFakeTimers();
    try {
      let n = 0;
      const t = setup({ sendImpl: async () => { if (n++ === 0) throw new Error("agent disconnected"); return { exitCode: 0, output: "" }; } });
      await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow("agent disconnected");
      expect((t.agentWs.sendCommand as jest.Mock).mock.calls).toHaveLength(1); // nothing started at once
      await jest.advanceTimersByTimeAsync(20 * 60_000);
      const calls = (t.agentWs.sendCommand as jest.Mock).mock.calls.map((c) => String(c[1]));
      expect(calls).toHaveLength(2);
      expect(calls[1]).toContain("-name 'tugra_appv_a1_data.*.ids' -mmin +15"); // only markers past the stale age: a restore still running keeps its own fresh
    } finally {
      jest.useRealTimers();
    }
  });

  it("a clustered app's restore does not stop its containers (swarm would replace a stopped task at once)", async () => {
    const t = setup({ app: { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", clusterId: "c1", constraintServerId: "s2", volumes: [{ name: "data", path: "/data" }] }, backup: { id: "vb1", appId: "a1", volumeName: "data", filename: "20260101.tar.gz", destinationId: null, hostServerId: "s2" } });
    await t.service.restore("u1", "a1", "vb1");
    expect((t.agentWs.sendCommand as jest.Mock).mock.calls[0][0]).toBe("s2"); // where its data is, not the app's own server
    expect(String((t.agentWs.sendCommand as jest.Mock).mock.calls[0][1])).not.toContain("docker stop");
  });

  it("a clustered app: refused while it runs on the volume, when its data's server is not known, and for a file left on another server", async () => {
    const app = { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", clusterId: "c1", constraintServerId: "s2", volumes: [{ name: "data", path: "/data" }] };
    const backup = { id: "vb1", appId: "a1", volumeName: "data", filename: "20260101.tar.gz", destinationId: null, hostServerId: "s2" };
    await expect(setup({ app, backup, send: { exitCode: 78, output: "TUGRA_VOLUME_IN_USE" } }).service.restore("u1", "a1", "vb1")).rejects.toMatchObject({ response: { code: "volume_in_use" } });
    const unknown = setup({ app: { ...app, constraintServerId: null }, backup });
    await expect(unknown.service.restore("u1", "a1", "vb1")).rejects.toMatchObject({ response: { code: "data_server_unknown" } });
    expect(unknown.agentWs.sendCommand).not.toHaveBeenCalled();
    const elsewhere = setup({ app, backup: { ...backup, hostServerId: null } }); // taken on the app's own server
    await expect(elsewhere.service.restore("u1", "a1", "vb1")).rejects.toMatchObject({ response: { code: "backup_on_other_server" } });
    expect(elsewhere.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("a clustered app: an old copy of an empty volume is not put over its data, a newer one that says it was empty is", async () => {
    const app = { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", clusterId: "c1", constraintServerId: "s2", volumes: [{ name: "data", path: "/data" }] };
    const backup = { id: "vb1", appId: "a1", volumeName: "data", filename: "20260101.tar.gz", destinationId: null, hostServerId: "s2", sizeBytes: 104n, emptyVolume: null as boolean | null };
    const old = setup({ app, backup });
    await expect(old.service.restore("u1", "a1", "vb1")).rejects.toMatchObject({ response: { code: "backup_empty" } });
    expect(old.agentWs.sendCommand).not.toHaveBeenCalled();
    for (const b of [{ ...backup, emptyVolume: true }, { ...backup, sizeBytes: 90_000n }]) {
      const ok = setup({ app, backup: b });
      await ok.service.restore("u1", "a1", "vb1");
      expect(ok.agentWs.sendCommand).toHaveBeenCalled();
    }
  });

  it("a compose app's backup goes back into the stack's own volume (its real docker name), never a plain app's name", async () => {
    const compose = "services:\n  db:\n    image: postgres:16\n    volumes: [\"pgdata:/var/lib/postgresql/data\"]\nvolumes:\n  pgdata: {}\n  shared:\n    external: true\n";
    const app = { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", source: "COMPOSE", composeFile: compose, volumes: [] };
    const t = setup({ app, backup: { id: "vb1", appId: "a1", volumeName: "pgdata", filename: "20260101.tar.gz", destinationId: null } });
    await t.service.restore("u1", "a1", "vb1");
    const script = String((t.agentWs.sendCommand as jest.Mock).mock.calls[0][1]);
    expect(script).toContain("tugra_a1_pgdata");
    expect(script).not.toContain("tugra_appv_a1_pgdata");
    // a backup of a volume the app no longer has (or an external one) is not restored anywhere
    const gone = setup({ app, backup: { id: "vb2", appId: "a1", volumeName: "shared", filename: "x.tar.gz", destinationId: null } });
    await expect(gone.service.restore("u1", "a1", "vb2")).rejects.toBeInstanceOf(NotFoundException);
    expect(gone.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("a dump backup is restored by the service's restore command in its running container, never into a volume", async () => {
    const compose = "services:\n  db:\n    image: postgres:16\n";
    const app = { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", source: "COMPOSE", composeFile: compose, volumes: [], composeDumps: [{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }] };
    const t = setup({ app, backup: { id: "vb1", appId: "a1", volumeName: "dump-db", filename: "x.dump.gz", destinationId: null } });
    await t.service.restore("u1", "a1", "vb1");
    const sc = String((t.agentWs.sendCommand as jest.Mock).mock.calls[0][1]);
    expect(sc).toContain(`docker exec -i "$C" sh -c 'psql -U postgres' < "$TMP"`);
    expect(sc).toContain("label=com.docker.compose.project=tugra_a1");
    expect(sc).not.toContain("tugra_restore_rb_");
  });

  it("requires the backups permission — nothing is dispatched", async () => {
    const t = setup({ requirePermThrows: true });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toBeInstanceOf(ForbiddenException);
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("404s when the backup does not exist", async () => {
    const t = setup({ backup: null });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toBeInstanceOf(NotFoundException);
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("audits success on exit 0 (the script exits 0 only from its success branch)", async () => {
    const t = setup({ send: { exitCode: 0, output: "noise\nTUGRA_RESTORE_OK" } });
    await t.service.restore("u1", "a1", "vb1");
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore", meta: { backupId: "vb1" } }));
    expect(t.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore_failed" }));
  });

  it("still succeeds on exit 0 when the OK marker was truncated out of the output (keys off the exit code, not the marker)", async () => {
    const t = setup({ send: { exitCode: 0, output: "" } }); // the agent's 64KB output cap can drop the end-of-output marker
    await t.service.restore("u1", "a1", "vb1");
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore" }));
    expect(t.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore_failed" }));
  });

  it("throws (no false success) when the agent restore exits non-zero", async () => {
    const t = setup({ send: { exitCode: 2, output: "tar: Unrecognized archive format" } });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toBeInstanceOf(BadGatewayException);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore_failed" }));
    expect(t.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore" }));
  });

  it("reports the old data as preserved on a pre-wipe abort (72) or a rollback (71)", async () => {
    for (const exitCode of [72, 71]) {
      const t = setup({ send: { exitCode, output: "" } });
      await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow(/existing volume data was preserved/);
      expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore_failed" }));
      expect(t.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore" }));
    }
  });

  it("exit 5 + TUGRA_GPG_MISSING is a clear gpg-missing error, not 'possibly partial', and names no rollback volume", async () => {
    const t = setup({ send: { exitCode: 5, output: "TUGRA_GPG_MISSING: gpg not found on this host (install gnupg)" } });
    const err = await t.service.restore("u1", "a1", "vb1").catch((e) => e);
    expect(err).toBeInstanceOf(BadGatewayException);
    expect(err.message).toMatch(/gpg is not installed[\s\S]*untouched/);
    expect(err.message).not.toMatch(/uncertain|tugra_restore_rb_/);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore_failed" }));
  });

  it("a bare exit 5 without the marker stays an uncertain outcome", async () => {
    const t = setup({ send: { exitCode: 5, output: "" } });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow(/outcome is uncertain/);
  });

  it("reports an uncertain outcome + the recovery volume on exit 70, and records it in the audit", async () => {
    const t = setup({ send: { exitCode: 70, output: "TUGRA_RESTORE_RECOVERY_REQUIRED" } });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow(/outcome is uncertain[\s\S]*tugra_restore_rb_/);
    expect(t.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: "app.volume_restore_failed", meta: expect.objectContaining({ rbVolume: expect.stringContaining("tugra_restore_rb_") }) }),
    );
  });

  it("treats a SIGKILL exit (-1) as an uncertain outcome, never 'preserved'", async () => {
    const t = setup({ send: { exitCode: -1, output: "" } });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow(/outcome is uncertain/);
  });

  it("records the failure and rethrows when the agent is offline / times out (never a silent success)", async () => {
    const t = setup({ sendImpl: () => Promise.reject(new Error("command timed out")) });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toThrow(/timed out/);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore_failed" }));
    expect(t.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_restore" }));
  });

  it("a restore that may still be running is not recorded as failed: its outcome is recorded when the server is back", async () => {
    const t = setup({ sendImpl: () => Promise.reject(new RestoreStillOutException()) });
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toBeInstanceOf(RestoreStillOutException);
    expect(t.audit.log).not.toHaveBeenCalled();
  });

  it("rejects a second concurrent restore for the same volume with 409 (no corrupting overlap)", async () => {
    let release!: (v: Send) => void;
    const gate = new Promise<Send>((res) => {
      release = res;
    });
    const t = setup({ sendImpl: () => gate });
    const first = t.service.restore("u1", "a1", "vb1"); // in flight (sendCommand pending on the gate)
    await new Promise((r) => setImmediate(r)); // let the first call take the per-volume lock
    await expect(t.service.restore("u1", "a1", "vb1")).rejects.toBeInstanceOf(ConflictException);
    release({ exitCode: 0, output: "TUGRA_RESTORE_OK" });
    await first;
    // lock released after the first completes → a later restore is allowed again
    await expect(t.service.restore("u1", "a1", "vb1")).resolves.toBeUndefined();
  });
});

describe("VolumeBackupsService.exportUrl", () => {
  const S3_DEST = { type: "S3", s3: { bucket: "b", region: "r", endpoint: "s3.example.com", accessKey: "AK", secretKey: "SK", prefix: "tugra" }, encryption: { enabled: false, key: "" } };
  const LOCAL_DEST = { type: "LOCAL", encryption: { enabled: false, key: "" } };
  const SHARE_JSON = '{"status":"success","url":"tdest/b/k","share":"https://s3.example.com/b/k?X-Amz-Signature=sig","expiry":86400}';

  function setup(dest: unknown, sendResult: { exitCode: number; output: string } = { exitCode: 0, output: SHARE_JSON }) {
    const app = { id: "a1", teamId: "t1", serverId: "s1", environmentId: "e1", volumes: [{ name: "data", path: "/data" }] };
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      volumeBackup: {
        findFirst: jest.fn().mockResolvedValue({ id: "vb1", appId: "a1", volumeName: "data", filename: "20260101.tar.gz", destinationId: (dest as { type: string }).type === "S3" ? "d1" : null }),
      },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("OWNER"), requireResourceAccess: jest.fn().mockResolvedValue(undefined) } as unknown as TeamAccessService;
    const agentWs = { sendCommand: jest.fn().mockResolvedValue(sendResult) } as unknown as AgentWsServer;
    const runner = { whileOverwriting: passThrough, destinationSpecById: jest.fn().mockResolvedValue(dest) } as unknown as VolumeBackupRunnerService;
    const service = new VolumeBackupsService(prisma, access, audit, agentWs, runner, {} as unknown as VolumeBackupSchedulerService, fakeAlerts);
    return { service, agentWs, audit };
  }

  it("returns a presigned url + expiry for an S3 backup, under the 'backup' capability", async () => {
    const t = setup(S3_DEST);
    const res = await t.service.exportUrl("u1", "a1", "vb1", 24);
    const [serverId, cmd, cap] = (t.agentWs.sendCommand as jest.Mock).mock.calls[0];
    expect(serverId).toBe("s1");
    expect(cap).toBe("backup");
    expect(cmd).toContain("mc share download --expire '24h'");
    expect(res.url).toBe("https://s3.example.com/b/k?X-Amz-Signature=sig");
    expect(res.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("rejects a LOCAL backup (no presignable object) without dispatching", async () => {
    const t = setup(LOCAL_DEST);
    await expect(t.service.exportUrl("u1", "a1", "vb1", 24)).rejects.toBeInstanceOf(BadRequestException);
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("BadGateway when mc fails, and never logs the presigned url", async () => {
    const t = setup(S3_DEST, { exitCode: 1, output: "mc: <ERROR> share failed" });
    await expect(t.service.exportUrl("u1", "a1", "vb1", 24)).rejects.toBeInstanceOf(BadGatewayException);
    expect(JSON.stringify((t.audit.log as jest.Mock).mock.calls)).not.toContain("http");
  });

  it("never puts the presigned url in the audit log on success", async () => {
    const t = setup(S3_DEST);
    await t.service.exportUrl("u1", "a1", "vb1", 24);
    expect(t.audit.log).toHaveBeenCalledWith(expect.objectContaining({ action: "app.volume_export" }));
    expect(JSON.stringify((t.audit.log as jest.Mock).mock.calls)).not.toContain("X-Amz");
  });
});

describe("VolumeBackupsService.list — run outcome, errorTail is WRITER-ONLY", () => {
  const row = {
    id: "v1", volumeName: "data", status: "FAILED", filename: "f.tar", sizeBytes: null, destinationId: null,
    createdBy: "u1", createdAt: new Date(), completedAt: new Date(),
    exitCode: 2, durationMs: 900, errorTail: "tar: scrubbed reason",
  };
  const mk = (perms: string[] | null) => {
    const { service, prisma, access } = make();
    (prisma as unknown as { volumeBackup: unknown }).volumeBackup = { findMany: jest.fn().mockResolvedValue([row]) };
    (prisma as unknown as { backupDestination: unknown }).backupDestination = { findMany: jest.fn().mockResolvedValue([]) };
    (access as unknown as { membershipPermissions: jest.Mock }).membershipPermissions = jest.fn().mockResolvedValue(perms ? new Set(perms) : null);
    return service;
  };

  it("a writer sees errorTail + exitCode + durationMs", async () => {
    const [v] = await mk(["backups"]).list("u1", "a1");
    expect(v.errorTail).toBe("tar: scrubbed reason");
    expect(v.exitCode).toBe(2);
    expect(v.durationMs).toBe(900);
  });

  it("a read-only member (or unknown membership) gets errorTail=null", async () => {
    const [v] = await mk([]).list("u1", "a1");
    expect(v.errorTail).toBeNull();
    expect(v.exitCode).toBe(2);
    expect(JSON.stringify(v)).not.toContain("scrubbed reason");
    expect((await mk(null).list("u1", "a1"))[0].errorTail).toBeNull();
  });
});

describe("VolumeBackupsService — app move interplay", () => {
  function mk(over: { move?: unknown; backup?: Record<string, unknown>; dest?: { type: string } } = {}) {
    const app = { id: "a1", teamId: "t1", serverId: "s2", environmentId: "e1", volumes: [{ name: "data", path: "/data" }] };
    const prisma = {
      application: { findUnique: jest.fn().mockResolvedValue(app) },
      appMove: { findFirst: jest.fn().mockResolvedValue(over.move ?? null) },
      volumeBackup: { findFirst: jest.fn().mockResolvedValue({ id: "vb1", appId: "a1", volumeName: "data", filename: "f.tar.gz", destinationId: null, hostServerId: null, ...over.backup }), findMany: jest.fn().mockResolvedValue([]) },
      backupDestination: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService;
    const access = { requirePermission: jest.fn().mockResolvedValue(undefined), teamRole: jest.fn().mockResolvedValue("OWNER"), requireResourceAccess: jest.fn().mockResolvedValue(undefined), membershipPermissions: jest.fn().mockResolvedValue(new Set(["backups"])) } as unknown as TeamAccessService;
    const agentWs = { sendCommand: jest.fn().mockResolvedValue({ exitCode: 0, output: "" }) } as unknown as AgentWsServer;
    const runner = { whileOverwriting: passThrough, destinationSpecById: jest.fn().mockResolvedValue(over.dest ?? { type: "LOCAL", encryption: { enabled: false, key: "" } }), runBackup: jest.fn().mockResolvedValue([]) } as unknown as VolumeBackupRunnerService;
    const service = new VolumeBackupsService(prisma, access, { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService, agentWs, runner, {} as unknown as VolumeBackupSchedulerService, fakeAlerts);
    return { service, agentWs, runner };
  }

  it("restore and import are refused with 409 app_move_in_progress while the app is moving (nothing dispatched); the manual backup is guarded in the runner", async () => {
    const t = mk({ move: { id: "mv1", phase: "TRANSFERRING" } });
    for (const call of [() => t.service.restore("u1", "a1", "vb1"), () => t.service.importFromUrl("u1", "a1", { ...input })]) {
      const e = await call().catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ConflictException);
      expect((e as ConflictException).getResponse()).toMatchObject({ code: "app_move_in_progress" });
    }
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("a LOCAL backup stamped with ANOTHER server cannot be restored here (409 backup_on_other_server); no command is sent", async () => {
    const t = mk({ backup: { hostServerId: "s1" } });
    const e = await t.service.restore("u1", "a1", "vb1").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ConflictException);
    expect((e as ConflictException).getResponse()).toMatchObject({ code: "backup_on_other_server" });
    expect(t.agentWs.sendCommand).not.toHaveBeenCalled();
  });

  it("an S3 backup is unaffected by hostServerId; a LOCAL one stamped with the CURRENT server (move back) or NULL restores", async () => {
    const s3 = mk({ backup: { hostServerId: "s1", destinationId: "d1" }, dest: { type: "S3", s3: { bucket: "b", region: "r", endpoint: "e", accessKey: "a", secretKey: "s", prefix: "" }, encryption: { enabled: false, key: "" } } as never });
    await expect(s3.service.restore("u1", "a1", "vb1")).resolves.toBeUndefined();
    await expect(mk({ backup: { hostServerId: "s2" } }).service.restore("u1", "a1", "vb1")).resolves.toBeUndefined();
    await expect(mk({ backup: { hostServerId: null } }).service.restore("u1", "a1", "vb1")).resolves.toBeUndefined();
  });

  it("an SFTP backup is off the box: restored after a server move, and not flagged as stranded", async () => {
    const sftp = { host: "h", port: 22, username: "u", password: "p", privateKey: "", path: "b", hostKey: "h".repeat(43) };
    const t = mk({ backup: { hostServerId: "s1", destinationId: "d2" }, dest: { type: "SFTP", sftp, encryption: { enabled: false, key: "" } } as never });
    await expect(t.service.restore("u1", "a1", "vb1")).resolves.toBeUndefined();
    const prisma = (t.service as unknown as { prisma: { volumeBackup: { findMany: jest.Mock }; backupDestination: { findMany: jest.Mock } } }).prisma;
    prisma.volumeBackup.findMany.mockResolvedValue([{ id: "s", appId: "a1", volumeName: "data", status: "SUCCESS", filename: "s", sizeBytes: null, destinationId: "d2", hostServerId: "s1", createdBy: "u", createdAt: new Date(), completedAt: null, exitCode: 0, durationMs: 1, errorTail: null }]);
    prisma.backupDestination.findMany.mockResolvedValue([{ id: "d2", type: "SFTP" }]);
    expect((await t.service.list("u1", "a1"))[0].onOtherServer).toBe(false);
  });

  it("the list view flags a stranded LOCAL backup (onOtherServer) and leaves S3 / unstamped rows alone", async () => {
    const t = mk();
    const prisma = (t.service as unknown as { prisma: { volumeBackup: { findMany: jest.Mock }; backupDestination: { findMany: jest.Mock } } }).prisma;
    prisma.volumeBackup.findMany.mockResolvedValue([
      { id: "a", appId: "a1", volumeName: "data", status: "SUCCESS", filename: "a", sizeBytes: null, destinationId: null, hostServerId: "s1", createdBy: "u", createdAt: new Date(), completedAt: null, exitCode: 0, durationMs: 1, errorTail: null },
      { id: "b", appId: "a1", volumeName: "data", status: "SUCCESS", filename: "b", sizeBytes: null, destinationId: "d1", hostServerId: "s1", createdBy: "u", createdAt: new Date(), completedAt: null, exitCode: 0, durationMs: 1, errorTail: null },
      { id: "c", appId: "a1", volumeName: "data", status: "SUCCESS", filename: "c", sizeBytes: null, destinationId: null, hostServerId: null, createdBy: "u", createdAt: new Date(), completedAt: null, exitCode: 0, durationMs: 1, errorTail: null },
    ]);
    prisma.backupDestination.findMany.mockResolvedValue([{ id: "d1", type: "S3" }]);
    const views = await t.service.list("u1", "a1");
    expect(Object.fromEntries(views.map((v) => [v.id, v.onOtherServer]))).toEqual({ a: true, b: false, c: false });
  });
});

describe("VolumeBackupsService: a compose app's database dumps", () => {
  const compose = "services:\n  db:\n    image: postgres:16\n  web:\n    image: app:1\n";
  const dumps = [{ service: "db", dump: "pg_dumpall -U postgres", restore: "psql -U postgres" }];
  function setupDumps(app: Record<string, unknown>, denied: string[] = []) {
    const update = jest.fn().mockResolvedValue({});
    const prisma = { application: { findUnique: jest.fn().mockResolvedValue(app), update } } as unknown as PrismaService;
    const requirePermission = jest.fn(async (_u: string, _t: string, perm: string) => {
      if (denied.includes(perm)) throw new ForbiddenException(perm);
    });
    const access = { requirePermission, teamRole: jest.fn().mockResolvedValue("OWNER"), requireResourceAccess: jest.fn() } as unknown as TeamAccessService;
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const service = new VolumeBackupsService(prisma, access, audit, {} as AgentWsServer, {} as VolumeBackupRunnerService, {} as VolumeBackupSchedulerService, fakeAlerts);
    return { service, update, audit, requirePermission };
  }
  const composeApp = { id: "a1", teamId: "t1", serverId: "s1", source: "COMPOSE", composeFile: compose, volumes: [] };

  it("stores them for a compose app and audits which services, never the commands (a command line may carry a password)", async () => {
    const t = setupDumps(composeApp);
    await expect(t.service.setComposeDumps("u1", "a1", dumps)).resolves.toEqual(dumps);
    expect(t.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { composeDumps: dumps } });
    expect(t.requirePermission).toHaveBeenCalledWith("u1", "t1", "backups");
    expect(t.requirePermission).toHaveBeenCalledWith("u1", "t1", "apps:config"); // the commands run inside the app's containers
    const meta = (t.audit.log as jest.Mock).mock.calls[0][0].meta;
    expect(meta).toEqual({ services: ["db"] });
    expect(JSON.stringify(meta)).not.toContain("pg_dumpall");
  });

  it("refuses a plain app, a service the compose file does not have, and a member without app configuration rights", async () => {
    await expect(setupDumps({ ...composeApp, source: "IMAGE" }).service.setComposeDumps("u1", "a1", dumps)).rejects.toBeInstanceOf(BadRequestException);
    await expect(setupDumps(composeApp).service.setComposeDumps("u1", "a1", [{ ...dumps[0], service: "cache" }])).rejects.toThrow(/no service named cache/);
    const denied = setupDumps(composeApp, ["apps:config"]);
    await expect(denied.service.setComposeDumps("u1", "a1", dumps)).rejects.toBeInstanceOf(ForbiddenException);
    expect(denied.update).not.toHaveBeenCalled();
  });

  it("an empty list turns them off", async () => {
    const t = setupDumps({ ...composeApp, composeDumps: dumps });
    await expect(t.service.setComposeDumps("u1", "a1", [])).resolves.toEqual([]);
    expect(t.update).toHaveBeenCalledWith({ where: { id: "a1" }, data: { composeDumps: [] } });
  });
});
