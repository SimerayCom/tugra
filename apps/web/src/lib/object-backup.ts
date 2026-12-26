import type { BackupDestination, ObkBucketStat, ObkPolicyView, ObkRunStats, ObkRunView } from "./types";

// Pure view helpers for the object-storage backup screens (no network, no React): the data shaping worth unit-testing.

/** An S3 bucket name as the hub accepts it (3..63 lowercase letters, digits, dots, hyphens; no edge dot/hyphen). */
export const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
export const DEFAULT_CRON = "0 1 * * *";
export const DEFAULT_LIMIT = 20;
export const DEFAULT_PORT = 9000;

export const isBucketName = (v: string): boolean => BUCKET_RE.test(v.trim());

/** A run (or the policy's last status) that is still going: the page polls fast while true. */
export function isRunning(p: Pick<ObkPolicyView, "lastStatus" | "latestRun"> | undefined | null): boolean {
  return !!p && (p.lastStatus === "RUNNING" || p.latestRun?.status === "RUNNING");
}

/** "0 1 * * *" -> { time: "01:00" } for a plain daily cron; any other expression is shown as the raw cron. */
export function dailyTime(cron: string): string | null {
  const m = /^\s*(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*\s*$/.exec(cron);
  if (!m) return null;
  const min = Number(m[1]);
  const hour = Number(m[2]);
  if (min > 59 || hour > 23) return null;
  return `${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
}

/** "2026-12-03T01:00:00.000Z" -> "2026-12-03 01:00 UTC". */
export const utcStamp = (iso: string): string => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** 0..100 progress of the bucket the helper is on, or null when nothing measurable has been reported yet. */
export function progressPct(stats: ObkRunStats | null | undefined): number | null {
  const p = stats?.progress;
  if (!p || p.total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((p.done / p.total) * 100)));
}

/** The result a bucket row shows: ok only when the helper said so AND nothing failed AND every sample matched. */
export function bucketVerdict(b: ObkBucketStat): "ok" | "partial" | "failed" {
  if (b.status === "failed") return "failed";
  if (b.status === "partial" || b.failed > 0 || b.verified.ok < b.verified.sampled || b.issues.length > 0) return "partial";
  return "ok";
}

/** Does the backup hold what the source holds (the headline of the verification table)? */
export function countsMatch(b: ObkBucketStat): boolean {
  return b.srcObjects === b.manifestObjects && b.manifestObjects === b.dstObjects && b.failed === 0;
}

/** Buckets of the latest finished or running BACKUP run, for the list card's verification table. */
export function latestBackupBuckets(p: Pick<ObkPolicyView, "latestRun">): ObkBucketStat[] {
  const r = p.latestRun;
  return r && r.kind === "BACKUP" && r.stats ? r.stats.buckets : [];
}

/** The translation key of a run's fixed error code. `helper-exit-N` maps to one key carrying the code. */
export function errorKey(code: string): { key: string; vars?: Record<string, string | number> } {
  const exit = /^helper-exit-(\d+)$/.exec(code);
  if (exit) return { key: "objectBackups.error.helper-exit", vars: { code: exit[1] } };
  return { key: ERROR_KEYS[code] ?? "objectBackups.error.unknown" };
}

/** Literal keys (so static key-usage checks keep working). */
const ERROR_KEYS: Record<string, string> = {
  "no-agent-image": "objectBackups.error.no-agent-image",
  "minio-not-found": "objectBackups.error.minio-not-found",
  "minio-not-running": "objectBackups.error.minio-not-running",
  "bad-network": "objectBackups.error.bad-network",
  "bad-address": "objectBackups.error.bad-address",
  "run-failed": "objectBackups.error.run-failed",
  "src-unreachable": "objectBackups.error.src-unreachable",
  "dst-unreachable": "objectBackups.error.dst-unreachable",
  "target-bucket": "objectBackups.error.target-bucket",
  versioning: "objectBackups.error.versioning",
  "no-passphrase": "objectBackups.error.no-passphrase",
  "no-gpg": "objectBackups.error.no-gpg",
  "no-jq": "objectBackups.error.no-jq",
  "no-mc": "objectBackups.error.no-mc",
  "manifest-missing": "objectBackups.error.manifest-missing",
  "manifest-corrupt": "objectBackups.error.manifest-corrupt",
  "source-app-missing": "objectBackups.error.source-app-missing",
  "env-unreadable": "objectBackups.error.env-unreadable",
  "no-credentials": "objectBackups.error.no-credentials",
  "destination-key-unavailable": "objectBackups.error.destination-key-unavailable",
  "destination-not-s3": "objectBackups.error.destination-not-s3",
  "destination-not-encrypted": "objectBackups.error.destination-not-encrypted",
  "target-not-separate": "objectBackups.error.target-not-separate",
  "agent-offline": "objectBackups.error.agent-offline",
  "dispatch-failed": "objectBackups.error.dispatch-failed",
  timeout: "objectBackups.error.timeout",
  "helper-missing": "objectBackups.error.helper-missing",
  "no-result": "objectBackups.error.no-result",
  "result-inconsistent": "objectBackups.error.result-inconsistent",
  "no-buckets": "objectBackups.error.no-buckets",
  "policy-missing": "objectBackups.error.policy-missing",
  "probe-incomplete": "objectBackups.error.probe-incomplete",
  "no-tools": "objectBackups.error.no-tools",
  unknown: "objectBackups.error.unknown",
};
export const ERROR_CODES: readonly string[] = Object.keys(ERROR_KEYS);

const ISSUE_KEYS: Record<string, string> = {
  "upload-failed": "objectBackups.issue.upload-failed",
  "delete-failed": "objectBackups.issue.delete-failed",
  "source-empty": "objectBackups.issue.source-empty",
  "manifest-write-failed": "objectBackups.issue.manifest-write-failed",
  "manifest-unreadable": "objectBackups.issue.manifest-unreadable",
  "target-missing": "objectBackups.issue.target-missing",
  "target-extra": "objectBackups.issue.target-extra",
  "manifest-mismatch": "objectBackups.issue.manifest-mismatch",
  "sample-mismatch": "objectBackups.issue.sample-mismatch",
  "dst-list-failed": "objectBackups.issue.dst-list-failed",
  "list-failed": "objectBackups.issue.list-failed",
  "no-result": "objectBackups.issue.no-result",
  lifecycle: "objectBackups.issue.lifecycle",
};
export const ISSUE_CODES: readonly string[] = Object.keys(ISSUE_KEYS);
export const issueKey = (code: string): string | null => ISSUE_KEYS[code] ?? null;

const MC_ERROR_KEYS: Record<string, string> = {
  "access-denied": "objectBackups.mcError.access-denied",
  "no-such-bucket": "objectBackups.mcError.no-such-bucket",
  signature: "objectBackups.mcError.signature",
  quota: "objectBackups.mcError.quota",
  timeout: "objectBackups.mcError.timeout",
  unreachable: "objectBackups.mcError.unreachable",
  "mc-error": "objectBackups.mcError.mc-error",
};
export const MC_ERROR_CODES: readonly string[] = Object.keys(MC_ERROR_KEYS);
export const mcErrorKey = (code: string): string | null => MC_ERROR_KEYS[code] ?? null;

const STATUS_KEYS = {
  RUNNING: "objectBackups.status.RUNNING",
  SUCCESS: "objectBackups.status.SUCCESS",
  PARTIAL: "objectBackups.status.PARTIAL",
  FAILED: "objectBackups.status.FAILED",
} as const;
export const statusKey = (s: ObkRunView["status"] | null): string => (s ? STATUS_KEYS[s] : "objectBackups.status.none");
export const statusTone = (s: ObkRunView["status"] | null): string => (s === "SUCCESS" ? "var(--c-g)" : s === "FAILED" ? "var(--c-r)" : s === "PARTIAL" ? "var(--c-am)" : s === "RUNNING" ? "var(--c-run)" : "var(--c-tx3)");

const BUCKET_STATUS_KEYS = { ok: "objectBackups.bucketStatus.ok", partial: "objectBackups.bucketStatus.partial", failed: "objectBackups.bucketStatus.failed" } as const;
export const bucketStatusKey = (s: "ok" | "partial" | "failed"): string => BUCKET_STATUS_KEYS[s];

/** The default restore target for a backed-up bucket: a NEW bucket next to it (never the live one). */
export function defaultRestoreTarget(bucket: string): string {
  const suffix = "-restored";
  const base = bucket.slice(0, 63 - suffix.length).replace(/[.-]+$/, "");
  return `${base}${suffix}`;
}

/** Destinations a policy can use: encrypted S3 ones the caller may use for the team (own team's, or manageable). */
export function usableObjectDestinations(all: readonly BackupDestination[], teamId: string | undefined): BackupDestination[] {
  return all.filter((d) => d.type === "S3" && d.encryptionEnabled && (d.teamId === teamId || d.canWrite));
}

export interface PolicyFormState {
  name: string;
  appId: string;
  sourceService: string;
  sourcePort: string;
  buckets: string[];
  destinationId: string;
  targetBucket: string;
  targetPrefix: string;
  cron: string;
  limit: string;
  enabled: boolean;
}

export const emptyForm = (): PolicyFormState => ({ name: "", appId: "", sourceService: "", sourcePort: String(DEFAULT_PORT), buckets: [], destinationId: "", targetBucket: "", targetPrefix: "", cron: DEFAULT_CRON, limit: String(DEFAULT_LIMIT), enabled: true });

export const formFromPolicy = (p: ObkPolicyView): PolicyFormState => ({
  name: p.name,
  appId: p.appId ?? "",
  sourceService: p.sourceService ?? "",
  sourcePort: String(p.sourcePort),
  buckets: [...p.buckets],
  destinationId: p.destinationId,
  targetBucket: p.targetBucket,
  targetPrefix: p.targetPrefix,
  cron: p.cron,
  limit: String(p.uploadLimitMiBps),
  enabled: p.enabled,
});

export interface FormProblems {
  name?: boolean;
  appId?: boolean;
  port?: boolean;
  destination?: boolean;
  targetBucket?: boolean;
  limit?: boolean;
  cron?: boolean;
}
/** Local validation mirroring the hub's rules (the hub re-checks everything). Empty object = ready to submit. */
export function formProblems(f: PolicyFormState, editing: boolean): FormProblems {
  const port = Number(f.sourcePort);
  const limit = Number(f.limit);
  const p: FormProblems = {};
  if (!f.name.trim()) p.name = true;
  if (!editing && !f.appId) p.appId = true;
  if (!Number.isInteger(port) || port < 1 || port > 65535) p.port = true;
  if (!f.destinationId) p.destination = true;
  if (!isBucketName(f.targetBucket)) p.targetBucket = true;
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) p.limit = true;
  if (!/^\s*(\S+\s+){4}\S+\s*$/.test(f.cron)) p.cron = true;
  return p;
}

/** The API body of the form (the source app is sent separately on create; it cannot change afterwards). */
export function toInput(f: PolicyFormState): { name: string; sourceService: string | null; sourcePort: number; buckets: string[]; destinationId: string; targetBucket: string; targetPrefix?: string; cron: string; enabled: boolean; uploadLimitMiBps: number } {
  return {
    name: f.name.trim(),
    sourceService: f.sourceService || null,
    sourcePort: Number(f.sourcePort),
    buckets: f.buckets,
    destinationId: f.destinationId,
    targetBucket: f.targetBucket.trim(),
    ...(f.targetPrefix.trim() ? { targetPrefix: f.targetPrefix.trim() } : {}),
    cron: f.cron.trim(),
    enabled: f.enabled,
    uploadLimitMiBps: Number(f.limit),
  };
}
