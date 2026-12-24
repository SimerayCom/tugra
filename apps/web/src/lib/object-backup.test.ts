import { describe, it, expect } from "vitest";
import {
  bucketVerdict,
  countsMatch,
  dailyTime,
  defaultRestoreTarget,
  emptyForm,
  errorKey,
  formProblems,
  isBucketName,
  isRunning,
  latestBackupBuckets,
  progressPct,
  toInput,
  usableObjectDestinations,
  utcStamp,
} from "./object-backup";
import type { BackupDestination, ObkBucketStat, ObkPolicyView, ObkRunView } from "./types";

const stat = (o: Partial<ObkBucketStat> = {}): ObkBucketStat => ({
  bucket: "data", status: "ok", srcObjects: 10, srcBytes: 100, uploaded: 10, uploadedBytes: 100, deleted: 0, skipped: 0, failed: 0, kept: 0, dstObjects: 10, dstBytes: 140,
  manifestObjects: 10, manifestBytes: 100, manifestState: "ok", verified: { sampled: 5, ok: 5, md5Checked: 5 }, errorCode: null, issues: [], ...o,
});
const dest = (o: Partial<BackupDestination>): BackupDestination => ({ id: "d", name: "d", type: "S3", teamId: "t1", s3Bucket: "b", s3Region: null, s3Endpoint: "e", s3Prefix: null, encryptionEnabled: true, hasCredentials: true, role: "ADMIN", canWrite: false, createdAt: "", ...o });

describe("object backup helpers", () => {
  it("a daily cron reads as a time, anything else stays a cron", () => {
    expect(dailyTime("0 1 * * *")).toBe("01:00");
    expect(dailyTime("30 14 * * *")).toBe("14:30");
    expect(dailyTime("0 1 * * 1")).toBeNull();
    expect(dailyTime("61 1 * * *")).toBeNull();
    expect(utcStamp("2026-12-03T01:00:00.000Z")).toBe("2026-12-03 01:00 UTC");
  });

  it("a bucket is only ok when nothing failed and every sample matched (never the helper's word alone)", () => {
    expect(bucketVerdict(stat())).toBe("ok");
    expect(bucketVerdict(stat({ failed: 1 }))).toBe("partial");
    expect(bucketVerdict(stat({ verified: { sampled: 5, ok: 4, md5Checked: 5 } }))).toBe("partial");
    expect(bucketVerdict(stat({ issues: ["target-missing"] }))).toBe("partial");
    expect(bucketVerdict(stat({ status: "partial" }))).toBe("partial");
    expect(bucketVerdict(stat({ status: "failed" }))).toBe("failed");
    expect(countsMatch(stat())).toBe(true);
    expect(countsMatch(stat({ dstObjects: 9 }))).toBe(false);
    expect(countsMatch(stat({ manifestObjects: 9 }))).toBe(false);
  });

  it("progress is the share of the bucket's changed objects done; unknown until the helper reports", () => {
    const base = { buckets: [], lifecycle: null, issues: [] };
    expect(progressPct({ ...base, progress: { bucket: "data", done: 100, total: 400, bytes: 1 } })).toBe(25);
    expect(progressPct({ ...base, progress: { bucket: "data", done: 500, total: 400, bytes: 1 } })).toBe(100);
    expect(progressPct({ ...base, progress: { bucket: "data", done: 0, total: 0, bytes: 0 } })).toBeNull();
    expect(progressPct({ ...base, progress: null })).toBeNull();
    expect(progressPct(null)).toBeNull();
  });

  it("running = the policy or its latest run says so; the verification table only shows BACKUP runs", () => {
    const run = (o: Partial<ObkRunView>): ObkRunView => ({ id: "r", policyId: "p", kind: "BACKUP", trigger: "manual", status: "SUCCESS", startedAt: "", finishedAt: null, stats: { buckets: [stat()], lifecycle: "ok", progress: null, issues: [] }, error: null, ...o });
    expect(isRunning({ lastStatus: "RUNNING", latestRun: null })).toBe(true);
    expect(isRunning({ lastStatus: "SUCCESS", latestRun: run({ status: "RUNNING" }) })).toBe(true);
    expect(isRunning({ lastStatus: "SUCCESS", latestRun: run({}) })).toBe(false);
    expect(isRunning(undefined)).toBe(false);
    expect(latestBackupBuckets({ latestRun: run({}) } as ObkPolicyView)).toHaveLength(1);
    expect(latestBackupBuckets({ latestRun: run({ kind: "RESTORE" }) } as ObkPolicyView)).toEqual([]);
    expect(latestBackupBuckets({ latestRun: null } as ObkPolicyView)).toEqual([]);
  });

  it("error codes map to translation keys; helper-exit carries its code; unknown never leaks raw text", () => {
    expect(errorKey("dst-unreachable").key).toBe("objectBackups.error.dst-unreachable");
    expect(errorKey("helper-exit-137")).toEqual({ key: "objectBackups.error.helper-exit", vars: { code: "137" } });
    expect(errorKey("<script>").key).toBe("objectBackups.error.unknown");
  });

  it("the default restore target is a NEW bucket next to the live one and stays a valid name", () => {
    expect(defaultRestoreTarget("uploads")).toBe("uploads-restored");
    expect(defaultRestoreTarget("a".repeat(63)).length).toBeLessThanOrEqual(63);
    expect(isBucketName(defaultRestoreTarget("a".repeat(63)))).toBe(true);
    expect(isBucketName("UPPER")).toBe(false);
    expect(isBucketName("ab")).toBe(false);
    expect(isBucketName("tugra-objbk.prod")).toBe(true);
  });

  it("destinations: encrypted S3 only, the team's own or one the caller can manage", () => {
    const all = [dest({ id: "own" }), dest({ id: "plain", encryptionEnabled: false }), dest({ id: "local", type: "LOCAL" }), dest({ id: "sftp", type: "SFTP" }), dest({ id: "foreign", teamId: "t2" }), dest({ id: "managed", teamId: "t2", canWrite: true })];
    expect(usableObjectDestinations(all, "t1").map((d) => d.id)).toEqual(["own", "managed"]);
  });

  it("form validation mirrors the hub and the body never carries more than the policy fields", () => {
    const f = { ...emptyForm(), name: " xcinex ", appId: "a1", destinationId: "d1", targetBucket: "tugra-objbk", buckets: ["data"] };
    expect(formProblems(f, false)).toEqual({});
    expect(formProblems({ ...f, targetBucket: "Bad Bucket" }, false).targetBucket).toBe(true);
    expect(formProblems({ ...f, sourcePort: "0" }, false).port).toBe(true);
    expect(formProblems({ ...f, limit: "0" }, false).limit).toBe(true);
    expect(formProblems({ ...f, limit: "1001" }, false).limit).toBe(true);
    expect(formProblems({ ...f, cron: "0 1 *" }, false).cron).toBe(true);
    expect(formProblems({ ...f, appId: "" }, false).appId).toBe(true);
    expect(formProblems({ ...f, appId: "" }, true).appId).toBeUndefined(); // the app is fixed when editing
    expect(toInput(f)).toEqual({ name: "xcinex", sourceService: null, sourcePort: 9000, buckets: ["data"], destinationId: "d1", targetBucket: "tugra-objbk", cron: "0 1 * * *", enabled: true, uploadLimitMiBps: 20 });
    expect(toInput({ ...f, targetPrefix: " a/b/ ", sourceService: "minio" })).toMatchObject({ targetPrefix: "a/b/", sourceService: "minio" });
  });
});
