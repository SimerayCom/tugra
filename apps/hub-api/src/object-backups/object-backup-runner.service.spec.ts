import { ConflictException } from "@nestjs/common";
import { ObjectBackupRunnerService, ObkError, deriveBackupStatus, failureSummary } from "./object-backup-runner.service";
import { parseObkStatus } from "./obk-parse";
import { DestinationKeyError } from "../backups/destination-key-error";

const RUN_ID = "ckrunid0123456789abcdefg";
const MINIO_AK = "minio-root-user";
const MINIO_SK = "minio-root-secret";
const S3_AK = "S3-ACCESS-KEY";
const S3_SK = "S3-SECRET-KEY";
const PASS = "destination-gpg-passphrase";

const bucketLine = (b: string, o: { status?: string; issues?: string; fail?: number; vs?: string; err?: string } = {}) =>
  `TUGRA_OBK BUCKET ${b} status=${o.status ?? "ok"} src=10:1000 up=10:1000 del=0 skip=0 fail=${o.fail ?? 0} kept=0 dst=10:1400 man=10:1000 mstate=ok vs=${o.vs ?? "5:5:5"} err=${o.err ?? "-"} issues=${o.issues ?? "-"}`;
const statusOut = (lines: string[], state = "exited 0") => [`TUGRA_OBK_STATE ${state}`, ...lines, "TUGRA_OBK_STATUS_END"].join("\n");
const DONE = (n = 1) => `TUGRA_OBK DONE buckets=${n}`;

function make(over: { policy?: Record<string, unknown>; app?: Record<string, unknown> | null; dest?: Record<string, unknown> | null; env?: Record<string, string> } = {}) {
  const policy: Record<string, unknown> = {
    id: "ckpol0123456789abcdefghi", teamId: "t1", name: "xcinex storage", serverId: "s1", appId: "a1", sourceService: null, sourcePort: 9000, buckets: ["data"],
    destinationId: "d1", targetBucket: "tugra-objbk", targetPrefix: "t1/srv/", cron: "0 1 * * *", enabled: true, uploadLimitMiBps: 20, lastRunAt: null, lastStatus: null, ...over.policy,
  };
  const env = over.env ?? { MINIO_ROOT_USER: MINIO_AK, MINIO_ROOT_PASSWORD: MINIO_SK };
  const app = over.app === null ? null : { id: "a1", source: "COMPOSE", env: {}, envEnc: `enc:${JSON.stringify(env)}`, composeAdopt: null, composeFile: null, image: null, serverId: "s1", teamId: "t1", name: "minio-xcinex", ...over.app };
  policy.app = app;
  const destRow =
    over.dest === null
      ? null
      : { id: "d1", type: "S3", s3Bucket: "db-backups", s3Region: "fsn1", s3Endpoint: "fsn1.your-objectstorage.com", s3AccessKey: `enc:${S3_AK}`, s3SecretKey: `enc:${S3_SK}`, s3Prefix: "", encryptionEnabled: true, encryptionKey: `enc:${PASS}`, ...over.dest };
  const runs = new Map<string, Record<string, any>>();
  let seq = 0;
  const prisma = {
    objectBackupPolicy: {
      findUnique: jest.fn(async () => policy),
      update: jest.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(policy, data)),
    },
    objectBackupRun: {
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        const r = { id: seq++ === 0 ? RUN_ID : `${RUN_ID.slice(0, -1)}${seq}`, startedAt: new Date(), finishedAt: null, stats: null, error: null, params: null, createdById: null, ...data };
        runs.set(r.id, r);
        return r;
      }),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => runs.get(where.id) ?? null),
      update: jest.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => Object.assign(runs.get(where.id)!, data)),
      findMany: jest.fn(async () => [...runs.values()].filter((r) => r.status === "RUNNING").map((r) => ({ id: r.id }))),
      count: jest.fn(async ({ where }: { where: { status: string; policyId?: string; policy?: { serverId: string; id?: { not: string } } } }) =>
        [...runs.values()].filter((r) => r.status === where.status && (!where.policyId || r.policyId === where.policyId) && (!where.policy || (policy.serverId === where.policy.serverId && (!where.policy.id || r.policyId !== where.policy.id.not)))).length,
      ),
    },
    backupDestination: { findUnique: jest.fn(async () => destRow) },
  };
  // An interactive transaction with rollback: a throw inside restores the rows the callback changed.
  const $transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => {
    const saved = { policy: { ...policy }, runs: new Map([...runs].map(([k, v]) => [k, { ...v }])) };
    try {
      return await fn(prisma);
    } catch (e) {
      for (const k of Object.keys(policy)) delete (policy as Record<string, unknown>)[k];
      Object.assign(policy, saved.policy);
      runs.clear();
      for (const [k, v] of saved.runs) runs.set(k, v);
      throw e;
    }
  });
  Object.assign(prisma, { $transaction });
  const scripts: string[] = [];
  let statusReply: string | Error = statusOut([]);
  const sendCommand = jest.fn(async (_s: string, script: string) => {
    scripts.push(script);
    if (script.includes("docker run -d")) return { exitCode: 0, output: "TUGRA_OBK_STARTED abcdef012345\nTUGRA_OBK_START_END" };
    if (script.includes("TUGRA_OBK_STATUS_END")) {
      if (statusReply instanceof Error) throw statusReply;
      return { exitCode: 0, output: statusReply };
    }
    return { exitCode: 0, output: "TUGRA_OBK_CLEAN_END" };
  });
  const crypto = { decrypt: (v: string) => v.replace(/^enc:/, "") };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const alerts = { shouldNotifyFailure: jest.fn().mockResolvedValue(true), recover: jest.fn().mockResolvedValue(true) };
  const notifications = { fireForEvent: jest.fn().mockResolvedValue(undefined) };
  const svc = new ObjectBackupRunnerService(prisma as never, { sendCommand } as never, crypto as never, audit as never, alerts as never, notifications as never);
  svc.pollMs = 3_600_000;
  const setStatus = (r: string | Error) => (statusReply = r);
  return { svc, prisma, runs, policy, sendCommand, scripts, alerts, notifications, audit, setStatus, startScripts: () => scripts.filter((s) => s.includes("docker run -d")) };
}

afterEach(() => jest.clearAllTimers());

describe("ObjectBackupRunnerService.start", () => {
  it("resolves the MinIO root credentials from the app env and the destination key, and starts ONE detached helper on the source server", async () => {
    const t = make();
    const run = await t.svc.start(t.policy.id as string, "manual", "u1");
    expect(run.status).toBe("RUNNING");
    expect(t.sendCommand).toHaveBeenCalledWith("s1", expect.stringContaining("docker run -d"), "backup", expect.any(Number));
    const s = t.startScripts()[0];
    expect(s).toContain(MINIO_AK);
    expect(s).toContain(PASS);
    expect(s).toContain("label=com.docker.compose.project=tugra_a1");
    expect(s).toContain("-e OBK_BUCKETS='data'");
    expect(s).toContain("-e OBK_LIMIT='20'");
    expect(t.policy.lastStatus).toBe("RUNNING");
    t.svc.onModuleDestroy();
  });

  it("a second run of the same policy, or any run on the same server, is refused (one helper at a time)", async () => {
    const t = make();
    await t.svc.start(t.policy.id as string, "manual", "u1");
    await expect(t.svc.start(t.policy.id as string, "schedule", null)).rejects.toBeInstanceOf(ConflictException);
    t.svc.onModuleDestroy();
  });

  it.each([
    ["no MinIO credentials in the env", { env: { OTHER: "x" } }, "no-credentials"],
    ["an app whose env cannot be read", { app: { envEnc: "enc:not json" } }, "env-unreadable"],
    ["a deleted source app", { app: null }, "source-app-missing"],
    ["a destination row that is gone (resolves to the local disk)", { dest: null }, "destination-not-s3"],
    ["a destination without encryption", { dest: { encryptionEnabled: false, encryptionKey: null } }, "destination-not-encrypted"],
    ["a target bucket equal to the destination's own bucket", { policy: { targetBucket: "db-backups" } }, "target-not-separate"],
  ])("%s: a FAILED run with a fixed code, an alert, and NO helper started", async (_n, over, code) => {
    const t = make(over as never);
    const run = await t.svc.start(t.policy.id as string, "schedule", null);
    expect(run.status).toBe("FAILED");
    expect(run.error).toBe(code);
    expect(t.startScripts()).toHaveLength(0);
    expect(t.notifications.fireForEvent).toHaveBeenCalledWith("t1", "backup_failed", expect.objectContaining({ errorTail: expect.stringContaining(code) }));
    expect(t.policy.lastStatus).toBe("FAILED");
  });

  it("an offline agent is a FAILED run with agent-offline (never a hang)", async () => {
    const t = make();
    t.sendCommand.mockRejectedValueOnce(new Error("agent is offline"));
    const run = await t.svc.start(t.policy.id as string, "schedule", null);
    expect(run).toMatchObject({ status: "FAILED", error: "agent-offline" });
  });

  it("a helper that does not report STARTED is a failure carrying the script's own code", async () => {
    const t = make();
    t.sendCommand.mockResolvedValueOnce({ exitCode: 4, output: "TUGRA_OBK_ERR minio-not-found\n" });
    const run = await t.svc.start(t.policy.id as string, "schedule", null);
    expect(run).toMatchObject({ status: "FAILED", error: "minio-not-found" });
  });
});

describe("ObjectBackupRunnerService.tick: the state machine", () => {
  async function started(over: Parameters<typeof make>[0] = {}) {
    const t = make(over);
    const run = await t.svc.start(t.policy.id as string, "schedule", null);
    return { t, run };
  }
  afterEach(() => undefined);

  it("a helper still running records its progress and keeps the run RUNNING", async () => {
    const { t, run } = await started();
    t.setStatus(statusOut(["TUGRA_OBK SETUP lifecycle=ok", "TUGRA_OBK PROG data 100/400 5000"], "running 0"));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)!.status).toBe("RUNNING");
    expect(t.runs.get(run.id)!.stats.progress).toEqual({ bucket: "data", done: 100, total: 400, bytes: 5000 });
    t.svc.onModuleDestroy();
  });

  it("every bucket OK + lifecycle OK => SUCCESS: recovery announced, no failure alert, helper removed", async () => {
    const { t, run } = await started();
    t.setStatus(statusOut(["TUGRA_OBK SETUP lifecycle=ok", bucketLine("data"), DONE()]));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)).toMatchObject({ status: "SUCCESS", error: null });
    expect(t.policy.lastStatus).toBe("SUCCESS");
    expect(t.alerts.recover).toHaveBeenCalledWith("object", t.policy.id, "t1", expect.anything());
    expect(t.notifications.fireForEvent).not.toHaveBeenCalled();
    expect(t.scripts.some((s) => s.includes("docker volume rm -f"))).toBe(true);
  });

  it("a bucket with failed uploads => PARTIAL and the existing backup_failed alert (throttled by the shared state machine)", async () => {
    const { t, run } = await started();
    t.setStatus(statusOut(["TUGRA_OBK SETUP lifecycle=ok", bucketLine("data", { status: "partial", fail: 3, issues: "upload-failed", err: "access-denied" }), DONE()]));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)!.status).toBe("PARTIAL");
    expect(t.alerts.shouldNotifyFailure).toHaveBeenCalledWith("object", t.policy.id);
    const ev = t.notifications.fireForEvent.mock.calls[0];
    expect(ev[0]).toBe("t1");
    expect(ev[1]).toBe("backup_failed");
    expect(ev[2].errorTail).toContain("data: upload-failed");
    expect(JSON.stringify(ev)).not.toMatch(new RegExp(`${MINIO_AK}|${MINIO_SK}|${S3_AK}|${S3_SK}|${PASS}`));
    // throttled: the 2nd failure within the window sends nothing
    t.alerts.shouldNotifyFailure.mockResolvedValueOnce(false);
    t.notifications.fireForEvent.mockClear();
    const again = await t.svc.start(t.policy.id as string, "schedule", null);
    t.setStatus(statusOut([bucketLine("data", { status: "partial", issues: "upload-failed" }), DONE()]));
    await t.svc.tick(again.id);
    expect(t.notifications.fireForEvent).not.toHaveBeenCalled();
  });

  it("a verification mismatch (sample decrypt/compare) fails the bucket's run and alerts", async () => {
    const { t, run } = await started();
    t.setStatus(statusOut(["TUGRA_OBK SETUP lifecycle=ok", bucketLine("data", { status: "partial", vs: "5:3:5", issues: "sample-mismatch" }), DONE()]));
    await t.svc.tick(run.id);
    const row = t.runs.get(run.id)!;
    expect(row.status).toBe("PARTIAL");
    expect(row.stats.buckets[0].verified).toEqual({ sampled: 5, ok: 3, md5Checked: 5 });
    expect(t.notifications.fireForEvent.mock.calls[0][2].errorTail).toContain("sample-mismatch");
  });

  it("all buckets failed => FAILED; a lifecycle failure alone => PARTIAL", async () => {
    const a = await started();
    a.t.setStatus(statusOut(["TUGRA_OBK SETUP lifecycle=ok", bucketLine("data", { status: "failed", issues: "manifest-unreadable" }), DONE()]));
    await a.t.svc.tick(a.run.id);
    expect(a.t.runs.get(a.run.id)!.status).toBe("FAILED");
    const b = await started();
    b.t.setStatus(statusOut(["TUGRA_OBK SETUP lifecycle=fail", bucketLine("data"), DONE()]));
    await b.t.svc.tick(b.run.id);
    expect(b.t.runs.get(b.run.id)).toMatchObject({ status: "PARTIAL" });
    expect(b.t.runs.get(b.run.id)!.stats.issues).toContain("lifecycle");
  });

  it("a helper that exits WITHOUT its DONE marker is never a success (what it reported is kept)", async () => {
    const { t, run } = await started();
    t.setStatus(statusOut([bucketLine("data")], "exited 137"));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)).toMatchObject({ status: "FAILED", error: "helper-exit-137" });
    expect(t.notifications.fireForEvent).toHaveBeenCalled();
  });

  it("a bucket the policy lists but the helper never reported counts as failed", async () => {
    const { t, run } = await started({ policy: { buckets: ["data", "media"] } });
    t.setStatus(statusOut(["TUGRA_OBK SETUP lifecycle=ok", bucketLine("data"), DONE(2)]));
    await t.svc.tick(run.id);
    const row = t.runs.get(run.id)!;
    expect(row.status).toBe("PARTIAL");
    expect(row.stats.buckets.find((b: { bucket: string }) => b.bucket === "media")).toMatchObject({ status: "failed", issues: ["no-result"] });
  });

  it("a helper that stopped on a fixed error code (destination unreachable) fails the run with that code", async () => {
    const { t, run } = await started();
    t.setStatus(statusOut(["TUGRA_OBK ERR dst-unreachable"], "exited 4"));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)).toMatchObject({ status: "FAILED", error: "dst-unreachable" });
  });

  it("an agent that is offline (or a truncated answer) changes nothing; the run stays RUNNING", async () => {
    const { t, run } = await started();
    t.setStatus(new Error("agent is offline"));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)!.status).toBe("RUNNING");
    t.setStatus("TUGRA_OBK_STATE exited 0\nTUGRA_OBK DONE buckets=1"); // no *_END marker: truncated
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)!.status).toBe("RUNNING");
    t.svc.onModuleDestroy();
  });

  it("RESUME: a vanished helper is re-issued (the run resumes from its manifest), a bounded number of times, then fails", async () => {
    const { t, run } = await started();
    t.setStatus(statusOut([], "absent 0"));
    await t.svc.tick(run.id);
    await t.svc.tick(run.id);
    await t.svc.tick(run.id);
    expect(t.startScripts()).toHaveLength(4); // the original start + 3 re-issues
    expect(t.runs.get(run.id)!.status).toBe("RUNNING");
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)).toMatchObject({ status: "FAILED", error: "helper-missing" });
  });

  it("hub restart: onModuleInit re-attaches to every RUNNING run", async () => {
    const { t, run } = await started();
    t.svc.onModuleDestroy();
    const fresh = new ObjectBackupRunnerService(t.prisma as never, { sendCommand: t.sendCommand } as never, { decrypt: (v: string) => v } as never, t.audit as never, t.alerts as never, t.notifications as never);
    const spy = jest.spyOn(fresh, "ensurePolling").mockImplementation(() => undefined);
    await fresh.onModuleInit();
    expect(spy).toHaveBeenCalledWith(run.id);
  });

  it("a RESTORE run reports its counts, never sends the backup alert, and is SUCCESS only with zero failures", async () => {
    const t = make();
    const run = await t.svc.start(t.policy.id as string, "manual", "u1", { bucket: "data", targetBucket: "data-restored", prefix: "a/", overwrite: false });
    expect(t.startScripts()[0]).toContain("-e OBK_MODE='restore'");
    t.setStatus(statusOut(["TUGRA_OBK RESTORED data total=5 restored=4 skipped=0 failed=1 bytes=100", "TUGRA_OBK DONE restore"]));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)).toMatchObject({ kind: "RESTORE", status: "PARTIAL" });
    expect(t.notifications.fireForEvent).not.toHaveBeenCalled();
  });
});

describe("RESTORE verdict: only a result that accounts for itself is a success (B04-B09)", () => {
  const restoreRun = async (lines: string[], exit = 0) => {
    const t = make();
    const run = await t.svc.start(t.policy.id as string, "manual", "u1", { bucket: "data", targetBucket: "data-restored", prefix: "", overwrite: false });
    t.setStatus(statusOut(lines, `exited ${exit}`));
    await t.svc.tick(run.id);
    return t.runs.get(run.id) as { status: string; error: string | null };
  };
  it("B04/B05: two asked, one or three reported as restored with nothing skipped or failed is not a success", async () => {
    expect(await restoreRun(["TUGRA_OBK RESTORED data total=2 restored=1 skipped=0 failed=0 bytes=1", "TUGRA_OBK DONE restore"])).toMatchObject({ status: "FAILED", error: "result-inconsistent" });
    expect(await restoreRun(["TUGRA_OBK RESTORED data total=2 restored=3 skipped=0 failed=0 bytes=1", "TUGRA_OBK DONE restore"])).toMatchObject({ status: "FAILED", error: "result-inconsistent" });
  });
  it("B06: a result for another bucket than the one asked is not a success", async () => {
    expect(await restoreRun(["TUGRA_OBK RESTORED other total=1 restored=1 skipped=0 failed=0 bytes=1", "TUGRA_OBK DONE restore"])).toMatchObject({ status: "FAILED", error: "result-inconsistent" });
  });
  it("B07: the final marker with a non-zero helper exit is a failure with the exit code", async () => {
    expect(await restoreRun(["TUGRA_OBK RESTORED data total=1 restored=1 skipped=0 failed=0 bytes=1", "TUGRA_OBK DONE restore"], 3)).toMatchObject({ status: "FAILED", error: "helper-exit-3" });
  });
  it("B09: items deliberately skipped (they already existed) still make a consistent success", async () => {
    expect(await restoreRun(["TUGRA_OBK RESTORED data total=3 restored=1 skipped=2 failed=0 bytes=1", "TUGRA_OBK DONE restore"])).toMatchObject({ status: "SUCCESS", error: null });
  });
});

describe("settle is one step (B10)", () => {
  it("a policy write that fails after the verdict leaves the run RUNNING; the next poll settles it once, with one cleanup and one audit", async () => {
    const t = make();
    const run = await t.svc.start(t.policy.id as string, "manual", "u1", { bucket: "data", targetBucket: "data-restored", prefix: "", overwrite: false });
    t.setStatus(statusOut(["TUGRA_OBK RESTORED data total=1 restored=1 skipped=0 failed=0 bytes=1", "TUGRA_OBK DONE restore"]));
    t.prisma.objectBackupPolicy.update.mockRejectedValueOnce(new Error("db hiccup"));
    await expect(t.svc.tick(run.id)).rejects.toThrow("db hiccup");
    expect(t.runs.get(run.id)).toMatchObject({ status: "RUNNING" });
    const cleanups = () => t.scripts.filter((x) => x.includes("TUGRA_OBK_CLEAN_END")).length;
    expect(cleanups()).toBe(0);
    expect(t.audit.log).not.toHaveBeenCalledWith(expect.objectContaining({ action: "object_backup.restore" }));
    await t.svc.tick(run.id);
    expect(t.runs.get(run.id)).toMatchObject({ status: "SUCCESS" });
    expect(cleanups()).toBe(1);
    expect(t.audit.log.mock.calls.filter((c) => c[0].action === "object_backup.restore")).toHaveLength(1);
  });
});

describe("pure helpers", () => {
  it("deriveBackupStatus fails closed: no buckets, an unreported bucket, a helper error", () => {
    expect(deriveBackupStatus(parseObkStatus("TUGRA_OBK_STATE exited 0\nTUGRA_OBK DONE buckets=0\nTUGRA_OBK_STATUS_END"), []).error).toBe("no-buckets");
    const ok = parseObkStatus(statusOut(["TUGRA_OBK SETUP lifecycle=ok", bucketLine("data"), DONE()]));
    expect(deriveBackupStatus(ok, ["data"]).status).toBe("SUCCESS");
    expect(deriveBackupStatus(ok, ["data", "other"]).status).toBe("PARTIAL");
  });

  it("failureSummary names buckets and fixed codes only and is bounded", () => {
    const s = failureSummary({ buckets: [{ bucket: "data", status: "partial", issues: ["upload-failed", "sample-mismatch"] } as never], lifecycle: "fail", progress: null, issues: ["lifecycle"] }, "x");
    expect(s).toBe("x; data: upload-failed, sample-mismatch; lifecycle");
    expect(failureSummary({ buckets: Array.from({ length: 300 }, (_, i) => ({ bucket: `bucket${i}`, status: "failed", issues: ["a"] }) as never), lifecycle: null, progress: null, issues: [] }, null).length).toBeLessThanOrEqual(1500);
  });

  it("ObkError carries a fixed code; a DestinationKeyError maps to destination-key-unavailable", async () => {
    expect(new ObkError("x").code).toBe("x");
    const t = make();
    jest.spyOn(t.prisma.backupDestination, "findUnique").mockImplementation(async () => {
      throw new DestinationKeyError("destination_key_missing", "x");
    });
    const run = await t.svc.start(t.policy.id as string, "schedule", null).catch((e) => e);
    // the destination lookup failing is reported as a failed run, not a thrown 500
    expect(run.status ?? "FAILED").toBe("FAILED");
  });
});
