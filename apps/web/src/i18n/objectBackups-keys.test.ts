import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import ob from "./locales/en/objectBackups.json";
import { ERROR_CODES, ISSUE_CODES, MC_ERROR_CODES, bucketStatusKey, errorKey, issueKey, mcErrorKey, statusKey } from "../lib/object-backup";

const SRC = path.resolve(__dirname, "..");
const lookup = (tree: unknown, dotted: string): unknown => dotted.split(".").reduce<unknown>((n, k) => (n && typeof n === "object" ? (n as Record<string, unknown>)[k] : undefined), tree);
const has = (key: string) => typeof lookup(ob, key.replace(/^objectBackups\./, "")) === "string";

const files = [
  ...readdirSync(path.join(SRC, "components/object-backups")).filter((f) => f.endsWith(".tsx") && !f.endsWith(".test.tsx")).map((f) => `components/object-backups/${f}`),
  "lib/object-backup.ts",
  "app/(app)/destinations/object-backups/page.tsx",
  "app/(app)/destinations/object-backups/new/page.tsx",
  "app/(app)/destinations/object-backups/[id]/page.tsx",
  "app/(app)/destinations/page.tsx",
];

describe("objectBackups i18n coverage", () => {
  it("every literal objectBackups.* key used by the UI exists in en/objectBackups.json", () => {
    const used = new Set<string>();
    for (const f of files) for (const m of readFileSync(path.join(SRC, f), "utf8").matchAll(/["'`](objectBackups\.[A-Za-z0-9_.-]+)["'`]/g)) used.add(m[1]);
    expect(used.size).toBeGreaterThan(60);
    expect([...used].filter((k) => !has(k))).toEqual([]);
  });

  it("every fixed code the hub can send has a translation (no raw code ever reaches the UI)", () => {
    // obk-parse.ts OBK_ERROR_CODES + the runner's own codes + object-backups.service / dto issue codes
    const hubErrors = [
      "no-agent-image", "minio-not-found", "minio-not-running", "bad-network", "bad-address", "run-failed", "src-unreachable", "dst-unreachable", "target-bucket", "versioning", "no-passphrase", "no-gpg", "no-jq", "no-mc",
      "manifest-missing", "manifest-corrupt", "source-app-missing", "env-unreadable", "no-credentials", "destination-key-unavailable", "destination-not-s3", "destination-not-encrypted", "target-not-separate",
      "agent-offline", "dispatch-failed", "timeout", "helper-missing", "no-result", "result-inconsistent", "no-buckets", "policy-missing", "probe-incomplete", "no-tools",
    ];
    for (const c of hubErrors) expect(has(errorKey(c).key) && errorKey(c).key !== "objectBackups.error.unknown", c).toBe(true);
    expect(has(errorKey("helper-exit-9").key)).toBe(true);
    for (const c of ["upload-failed", "delete-failed", "source-empty", "manifest-write-failed", "manifest-unreadable", "target-missing", "target-extra", "manifest-mismatch", "sample-mismatch", "dst-list-failed", "list-failed", "no-result", "lifecycle"]) {
      const k = issueKey(c);
      expect(k && has(k), c).toBe(true);
    }
    for (const c of ["access-denied", "no-such-bucket", "signature", "quota", "timeout", "unreachable", "mc-error"]) {
      const k = mcErrorKey(c);
      expect(k && has(k), c).toBe(true);
    }
    expect(ERROR_CODES.every((c) => has(errorKey(c).key))).toBe(true);
    expect(ISSUE_CODES.every((c) => has(issueKey(c) as string))).toBe(true);
    expect(MC_ERROR_CODES.every((c) => has(mcErrorKey(c) as string))).toBe(true);
    for (const s of ["RUNNING", "SUCCESS", "PARTIAL", "FAILED"] as const) expect(has(statusKey(s))).toBe(true);
    expect(has(statusKey(null))).toBe(true);
    for (const s of ["ok", "partial", "failed"] as const) expect(has(bucketStatusKey(s))).toBe(true);
  });

  it("states the safety facts: encrypted, separate bucket, 30 days, no Object Lock", () => {
    expect(ob.subtitle).toMatch(/encrypted/);
    expect(ob.form.targetBucketHint).toMatch(/separate bucket/);
    expect(ob.form.targetBucketHint).toMatch(/30 days/);
    expect(ob.form.targetBucketHint).toMatch(/Object Lock is never turned on/);
    expect(ob.restore.overwrite).toMatch(/Overwrite/);
  });
});
