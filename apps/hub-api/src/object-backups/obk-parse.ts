import type { ObkBucketStat, ObkRestoreStat } from "./dto";
import { parseLsBuckets } from "../object-migrations/obj-parse";

/**
 * Parsers for the marker lines the object-backup scripts print. STRICT by design: a marker the script should have printed but did
 * not (a missing `*_END`), an unknown state or a malformed value is reported as such so the caller fails CLOSED. mc text is never
 * trusted: the foreground probe wraps it in base64 and the detached helper prints counts and fixed codes only.
 */

const lines = (output: string): string[] => (output ?? "").split(/\r?\n/);
export const hasLine = (output: string, marker: string): boolean => lines(output).some((l) => l.trim() === marker);

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
function decodeOut(output: string, name: string): string | null {
  for (const l of lines(output)) {
    const m = /^TUGRA_OBK_OUT (\S+)(?: (\S*))?$/.exec(l.trim());
    if (!m || m[1] !== name) continue;
    const b64 = m[2] ?? "";
    if (!B64.test(b64) || b64.length % 4 !== 0) return null;
    return Buffer.from(b64, "base64").toString("utf8");
  }
  return null;
}

/** Fixed codes the host script or the helper can report; anything else is rendered as `unknown`. */
export const OBK_ERROR_CODES = [
  "no-agent-image",
  "minio-not-found",
  "minio-not-running",
  "bad-network",
  "bad-address",
  "run-failed",
  "src-unreachable",
  "dst-unreachable",
  "target-bucket",
  "versioning",
  "no-passphrase",
  "no-gpg",
  "no-jq",
  "no-mc",
  "manifest-missing",
  "manifest-corrupt",
] as const;
export type ObkErrorCode = (typeof OBK_ERROR_CODES)[number] | "unknown";
const CODE_SET: ReadonlySet<string> = new Set(OBK_ERROR_CODES);
export const asErrorCode = (c: string | undefined | null): ObkErrorCode => (c && CODE_SET.has(c) ? (c as ObkErrorCode) : "unknown");

export interface ObkProbe {
  complete: boolean;
  noAgentImage: boolean;
  /** Host-script failure code (minio-not-found, ...), or null. */
  hostError: ObkErrorCode | null;
  tool: { present: boolean; version: string | null } | null;
  missingTools: string[];
  reach: { src: boolean | null; dst: boolean | null };
  buckets: string[];
}

export function parseObkProbe(output: string): ObkProbe {
  const ls = lines(output).map((l) => l.trim());
  const err = ls.map((l) => /^TUGRA_OBK_ERR (\S+)$/.exec(l)).find((m) => m);
  const tool = ls.map((l) => /^TUGRA_OBK_TOOL mc ([01]) (\S+)$/.exec(l)).find((m) => m);
  const tools = ls.map((l) => /^TUGRA_OBK_TOOLS missing=(.*)$/.exec(l)).find((m) => m);
  const reach = (side: string): boolean | null => {
    const m = ls.map((l) => new RegExp(`^TUGRA_OBK_REACH ${side} (ok|fail)$`).exec(l)).find((x) => x);
    return m ? m[1] === "ok" : null;
  };
  const missing = tools && tools[1].trim() !== "none" ? tools[1].trim().split(/\s+/).filter((t) => /^[a-z0-9]+$/.test(t)) : [];
  const lsSrc = decodeOut(output, "ls_src");
  return {
    complete: hasLine(output, "TUGRA_OBK_PROBE_END"),
    noAgentImage: err?.[1] === "no-agent-image",
    hostError: err && err[1] !== "no-agent-image" ? asErrorCode(err[1]) : null,
    tool: tool ? { present: tool[1] === "1", version: tool[2] === "-" ? null : tool[2] } : null,
    missingTools: missing,
    reach: { src: reach("src"), dst: reach("dst") },
    buckets: lsSrc ? parseLsBuckets(lsSrc) : [],
  };
}

export interface ObkStarted {
  started: boolean;
  complete: boolean;
  error: ObkErrorCode | null;
}
export function parseObkStarted(output: string): ObkStarted {
  const ls = lines(output).map((l) => l.trim());
  const err = ls.map((l) => /^TUGRA_OBK_ERR (\S+)$/.exec(l)).find((m) => m);
  return { started: ls.some((l) => /^TUGRA_OBK_STARTED [0-9a-f]{12}$/.test(l)), complete: hasLine(output, "TUGRA_OBK_START_END"), error: err ? asErrorCode(err[1]) : null };
}

const int = (v: string): number => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
};
const BUCKET = "[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]";
const PAIR = "(\\d+):(\\d+)";
const BUCKET_LINE = new RegExp(
  `^TUGRA_OBK BUCKET (${BUCKET}) status=(ok|partial|failed) src=${PAIR} up=${PAIR} del=(\\d+) skip=(\\d+) fail=(\\d+) kept=(\\d+) dst=${PAIR} man=${PAIR} mstate=(ok|missing|corrupt|-) vs=(\\d+):(\\d+):(\\d+) err=([a-z-]+) issues=([a-z,-]+)$`,
);
const RESTORED_LINE = new RegExp(`^TUGRA_OBK RESTORED (${BUCKET}) total=(\\d+) restored=(\\d+) skipped=(\\d+) failed=(\\d+) bytes=(\\d+)$`);
const PROG_LINE = new RegExp(`^TUGRA_OBK PROG (${BUCKET}) (\\d+)/(\\d+) (\\d+)$`);

export type HelperState = "running" | "exited" | "dead" | "absent" | "created" | "paused" | "restarting" | "removing" | "unknown";
const STATES: ReadonlySet<string> = new Set(["running", "exited", "dead", "absent", "created", "paused", "restarting", "removing"]);

export interface ObkStatus {
  complete: boolean;
  state: HelperState;
  exitCode: number;
  buckets: ObkBucketStat[];
  restore: ObkRestoreStat | null;
  lifecycle: "ok" | "fail" | null;
  noBuckets: boolean;
  /** `TUGRA_OBK ERR <code>` from the helper (it exited before doing the work). */
  error: ObkErrorCode | null;
  done: boolean;
  progress: { bucket: string; done: number; total: number; bytes: number } | null;
}

/**
 * The verdict of a finished RESTORE run from its one result line. Only a result that accounts for itself is trusted: it must name
 * the bucket that was asked for, its counts must add up (restored + skipped + failed = total, all whole and non-negative) and the
 * helper must have exited 0 after its final marker. Anything else is never a success ("result-inconsistent"); a run whose every
 * item was deliberately skipped is a success (nothing needed writing), a run with failures is PARTIAL or FAILED.
 * The verdict says what the helper reported; it is not a read-back of the restored objects.
 */
export function restoreVerdict(expectedBucket: string | null, st: Pick<ObkStatus, "done" | "exitCode" | "restore" | "error">): { status: "SUCCESS" | "PARTIAL" | "FAILED"; error: string | null } {
  if (st.error) return { status: "FAILED", error: st.error };
  const r = st.restore;
  if (!st.done || !r) return { status: "FAILED", error: st.exitCode === 0 ? "no-result" : `helper-exit-${st.exitCode}` };
  if (st.exitCode !== 0) return { status: "FAILED", error: `helper-exit-${st.exitCode}` };
  const counts = [r.total, r.restored, r.skipped, r.failed];
  const whole = counts.every((n) => Number.isSafeInteger(n) && n >= 0);
  if ((expectedBucket !== null && r.bucket !== expectedBucket) || !whole || r.restored + r.skipped + r.failed !== r.total) {
    return { status: "FAILED", error: "result-inconsistent" };
  }
  if (r.failed === 0) return { status: "SUCCESS", error: null };
  return { status: r.restored > 0 ? "PARTIAL" : "FAILED", error: null };
}

export function parseObkStatus(output: string): ObkStatus {
  const st: ObkStatus = { complete: hasLine(output, "TUGRA_OBK_STATUS_END"), state: "unknown", exitCode: 0, buckets: [], restore: null, lifecycle: null, noBuckets: false, error: null, done: false, progress: null };
  const byBucket = new Map<string, ObkBucketStat>();
  for (const raw of lines(output)) {
    const l = raw.trim();
    const state = /^TUGRA_OBK_STATE (\S+) (-?\d+)$/.exec(l);
    if (state) {
      st.state = STATES.has(state[1]) ? (state[1] as HelperState) : "unknown";
      st.exitCode = int(state[2]);
      continue;
    }
    const b = BUCKET_LINE.exec(l);
    if (b) {
      const g = (i: number) => int(b[i]);
      byBucket.set(b[1], {
        bucket: b[1],
        status: b[2] as ObkBucketStat["status"],
        srcObjects: g(3),
        srcBytes: g(4),
        uploaded: g(5),
        uploadedBytes: g(6),
        deleted: g(7),
        skipped: g(8),
        failed: g(9),
        kept: g(10),
        dstObjects: g(11),
        dstBytes: g(12),
        manifestObjects: g(13),
        manifestBytes: g(14),
        manifestState: b[15] === "-" ? null : (b[15] as "ok" | "missing" | "corrupt"),
        verified: { sampled: g(16), ok: g(17), md5Checked: g(18) },
        errorCode: b[19] === "-" ? null : b[19],
        issues: b[20] === "-" ? [] : b[20].split(","),
      });
      continue;
    }
    const r = RESTORED_LINE.exec(l);
    if (r) {
      st.restore = { bucket: r[1], total: int(r[2]), restored: int(r[3]), skipped: int(r[4]), failed: int(r[5]), bytes: int(r[6]) };
      continue;
    }
    const p = PROG_LINE.exec(l);
    if (p) {
      st.progress = { bucket: p[1], done: int(p[2]), total: int(p[3]), bytes: int(p[4]) };
      continue;
    }
    const setup = /^TUGRA_OBK SETUP (lifecycle|buckets)=(\S+)$/.exec(l);
    if (setup) {
      if (setup[1] === "lifecycle") st.lifecycle = setup[2] === "ok" ? "ok" : "fail";
      else if (setup[2] === "none") st.noBuckets = true;
      continue;
    }
    const e = /^TUGRA_OBK ERR (\S+)$/.exec(l);
    if (e) {
      st.error = asErrorCode(e[1]);
      continue;
    }
    if (/^TUGRA_OBK DONE( |$)/.test(l)) st.done = true;
  }
  st.buckets = [...byBucket.values()];
  return st;
}
