import { z } from "zod";
import { CRON } from "../backups/dto";
import { minCronGapMs } from "../common/cron";
import { BUCKET_RE } from "../object-migrations/dto";

/** An S3 bucket name (3..63, lowercase letters, digits, dots, hyphens): the same rule the object migration uses. */
const Bucket = z.string().regex(BUCKET_RE);

/** The nightly default; a run is a full listing of the source, so it may not be scheduled more often than hourly. */
export const OBK_DEFAULT_CRON = "0 1 * * *";
export const OBK_DEFAULT_LIMIT_MIBPS = 20;
export const OBK_MAX_BUCKETS = 200;
const OBK_CRON = CRON.refine((c) => (minCronGapMs(c) ?? 0) >= 3_600_000, "may run at most once an hour");

/** Key prefix inside the target bucket. Plain path segments only (letters, digits, `.` `_` `-`, single spaces): it travels in a
 *  container env var and into every mc path. Normalised to "" or "a/b/" (no leading slash, one trailing slash). */
const PREFIX_SEGMENT = /^[A-Za-z0-9._-]+(?: [A-Za-z0-9._-]+)*$/;
export function normalizePrefix(raw: string): string | null {
  const parts = raw
    .trim()
    .split("/")
    .filter((p) => p !== "");
  if (parts.length > 8) return null;
  for (const p of parts) if (!PREFIX_SEGMENT.test(p) || p === "." || p === ".." || p.length > 100) return null;
  return parts.length ? `${parts.join("/")}/` : "";
}
const Prefix = z
  .string()
  .max(400)
  .transform((v, ctx) => {
    const n = normalizePrefix(v);
    if (n === null) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "invalid prefix" });
    return n ?? "";
  });

const Service = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/);

const Fields = {
  name: z.string().trim().min(1).max(80),
  sourceService: Service.nullable().optional(),
  sourcePort: z.number().int().min(1).max(65535).default(9000),
  buckets: z.array(Bucket).max(OBK_MAX_BUCKETS).default([]),
  destinationId: z.string().min(1),
  targetBucket: Bucket,
  targetPrefix: Prefix.optional(),
  cron: OBK_CRON.default(OBK_DEFAULT_CRON),
  enabled: z.boolean().default(true),
  uploadLimitMiBps: z.number().int().min(1).max(1000).default(OBK_DEFAULT_LIMIT_MIBPS),
};

export const CreateObjectBackupSchema = z.object({ appId: z.string().min(1), ...Fields });
export type CreateObjectBackupInput = z.infer<typeof CreateObjectBackupSchema>;

/** Every field optional; the source app is fixed at creation (delete and recreate to point a policy elsewhere). */
export const UpdateObjectBackupSchema = z
  .object({
    name: Fields.name,
    sourceService: Fields.sourceService,
    sourcePort: z.number().int().min(1).max(65535),
    buckets: Fields.buckets,
    destinationId: Fields.destinationId,
    targetBucket: Fields.targetBucket,
    targetPrefix: Prefix,
    cron: OBK_CRON,
    enabled: z.boolean(),
    uploadLimitMiBps: Fields.uploadLimitMiBps,
  })
  .partial()
  .strict();
export type UpdateObjectBackupInput = z.infer<typeof UpdateObjectBackupSchema>;

/**
 * Restore one backed-up bucket (optionally only the keys under `prefix`) into `targetBucket` on the same MinIO. `confirm` must
 * equal the target bucket name (typed confirmation on the page); `overwrite` is the explicit flag, off by default (existing
 * objects are then skipped, never replaced).
 */
export const RestoreObjectBackupSchema = z.object({
  bucket: Bucket,
  targetBucket: Bucket,
  prefix: z
    .string()
    .max(512)
    .refine((p) => !p.includes("\0"), "invalid prefix")
    .optional(),
  overwrite: z.boolean().default(false),
  confirm: z.string().min(1).max(100),
});
export type RestoreObjectBackupInput = z.infer<typeof RestoreObjectBackupSchema>;

export const ListObjectBackupsQuerySchema = z.object({ teamId: z.string().min(1).optional() });

export type ObkRunStatus = "RUNNING" | "SUCCESS" | "PARTIAL" | "FAILED";
export type ObkRunKind = "BACKUP" | "RESTORE";

/** Per-bucket result of one BACKUP run (counts only). `status` is the script's verdict for the bucket. */
export interface ObkBucketStat {
  bucket: string;
  status: "ok" | "partial" | "failed";
  srcObjects: number;
  srcBytes: number;
  uploaded: number;
  uploadedBytes: number;
  deleted: number;
  skipped: number;
  failed: number;
  kept: number;
  dstObjects: number;
  dstBytes: number;
  manifestObjects: number;
  manifestBytes: number;
  manifestState: "ok" | "missing" | "corrupt" | null;
  verified: { sampled: number; ok: number; md5Checked: number };
  errorCode: string | null;
  issues: string[];
}

/** Per-bucket result of a RESTORE run. */
export interface ObkRestoreStat {
  bucket: string;
  total: number;
  restored: number;
  skipped: number;
  failed: number;
  bytes: number;
}

export interface ObkRunStats {
  buckets: ObkBucketStat[];
  restore?: ObkRestoreStat | null;
  lifecycle: "ok" | "fail" | null;
  progress: { bucket: string; done: number; total: number; bytes: number } | null;
  /** Run-level fixed codes (no secrets): lifecycle, buckets-none, ... */
  issues: string[];
}

export interface ObkRunView {
  id: string;
  policyId: string;
  kind: ObkRunKind;
  trigger: "schedule" | "manual";
  status: ObkRunStatus;
  startedAt: Date;
  finishedAt: Date | null;
  stats: ObkRunStats | null;
  error: string | null;
}

export interface ObkPolicyView {
  id: string;
  name: string;
  teamId: string;
  serverId: string;
  serverName: string | null;
  appId: string | null;
  appName: string | null;
  sourceService: string | null;
  sourcePort: number;
  buckets: string[];
  destinationId: string;
  destinationName: string | null;
  targetBucket: string;
  targetPrefix: string;
  cron: string;
  nextRun: string | null;
  enabled: boolean;
  uploadLimitMiBps: number;
  lastRunAt: Date | null;
  lastStatus: ObkRunStatus | null;
  latestRun: ObkRunView | null;
  canWrite: boolean;
  createdAt: Date;
  updatedAt: Date;
}

/** A MinIO app a policy can be created for (no credential, only names). */
export interface ObkSourceCandidate {
  appId: string;
  teamId: string;
  appName: string;
  serverId: string;
  serverName: string | null;
  source: string;
  services: string[];
}

export interface ObkSourceBuckets {
  buckets: string[];
  reachable: boolean;
  /** Fixed code when the source cannot be listed (no-credentials, minio-not-found, src-unreachable, ...), else null. */
  error: string | null;
}
