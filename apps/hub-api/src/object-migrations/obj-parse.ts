/**
 * Parsers for the marker lines the object-migration scripts print. STRICT by design: a marker the script should have
 * printed but did not (a missing `*_END`, an unparsable value) is reported as such so the caller fails CLOSED. mc text is
 * never trusted: it arrives base64-wrapped (`TUGRA_OBJ_OUT <name> <b64>`) and is only ever read with strict JSON.parse
 * per line, never interpolated anywhere.
 */

import { IAM_ERRORS, IAM_KINDS, type ObjectIamError, type ObjectIamKind, type ObjectIamKinds } from "./dto";

const lines = (output: string): string[] => (output ?? "").split(/\r?\n/);

/** True when the exact marker line is present (whole-line match, so a base64 payload can never fake one). */
export function hasMarker(output: string, marker: string): boolean {
  return lines(output).some((l) => l.trim() === marker);
}

const B64 = /^[A-Za-z0-9+/]*={0,2}$/;
const OUT_NAME = /^[A-Za-z0-9._-]{1,200}$/;

/** Decode every `TUGRA_OBJ_OUT <name> <b64>` line into name -> text. Garbage (bad base64, bad name) is skipped, never thrown. */
export function decodeOutputs(output: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of lines(output)) {
    const mm = /^TUGRA_OBJ_OUT (\S+)(?: (\S*))?$/.exec(l.trim());
    if (!mm || !OUT_NAME.test(mm[1])) continue;
    const b64 = mm[2] ?? "";
    if (!B64.test(b64) || b64.length % 4 !== 0) continue;
    try {
      m.set(mm[1], Buffer.from(b64, "base64").toString("utf8"));
    } catch {
      /* skip */
    }
  }
  return m;
}

/** Strict JSON-lines: each non-empty line that parses as a JSON object. Everything else is ignored. */
export function jsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const l of (text ?? "").split(/\r?\n/)) {
    const t = l.trim();
    if (!t.startsWith("{")) continue;
    try {
      const j: unknown = JSON.parse(t);
      if (j && typeof j === "object" && !Array.isArray(j)) out.push(j as Record<string, unknown>);
    } catch {
      /* not JSON */
    }
  }
  return out;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** An S3 bucket name as the DTO accepts it (so a hostile/odd listing entry never becomes a bucket row). */
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

/** Bucket names from `mc ls --json <alias>` (folder entries with a trailing "/"). */
export function parseLsBuckets(text: string): string[] {
  const names: string[] = [];
  for (const j of jsonLines(text)) {
    if (j.status !== "success" || typeof j.key !== "string") continue;
    const name = j.key.replace(/\/+$/, "");
    if (BUCKET.test(name)) names.push(name);
  }
  return [...new Set(names)].sort();
}

/** `mc du --json <alias/bucket>` => { objects, bytes } | null (null = missing/unparsable/timed out: size unknown, never 0). */
export function parseDu(text: string): { objects: number; bytes: number } | null {
  for (const j of jsonLines(text)) {
    if (j.status !== "success") continue;
    const bytes = num(j.size) ?? num(j.totalSize);
    const objects = num(j.objects) ?? num(j.totalObjects);
    if (bytes !== null && objects !== null) return { objects, bytes };
  }
  return null;
}

/** Informational versioning state from `mc version info`: "enabled" | "suspended" | "unversioned" | null (unknown). */
export function parseVersioning(text: string): "enabled" | "suspended" | "unversioned" | null {
  for (const j of jsonLines(text)) {
    const v = (j.versioning as { status?: unknown } | undefined)?.status;
    if (typeof v === "string") {
      const s = v.toLowerCase();
      return s === "enabled" ? "enabled" : s === "suspended" ? "suspended" : "unversioned";
    }
  }
  const t = (text ?? "").toLowerCase();
  if (/\bunversioned\b/.test(t)) return "unversioned";
  if (/\bsuspended\b/.test(t)) return "suspended";
  if (/\benabled\b/.test(t)) return "enabled";
  return null;
}

/**
 * The bucket's object lock (WORM retention) from `mc retention info --default --json`: "enabled" when the bucket was made with object lock
 * (`{"enabled":"Enabled",...,"status":"success"}`, with or without a default retention), "none" when the server says the bucket does not support
 * locking, null when it could not be told (another error, an S3 provider without the call, no output).
 */
export function parseObjectLock(text: string): "enabled" | "none" | null {
  for (const j of jsonLines(text)) {
    if (j.status === "success" && typeof j.enabled === "string") return j.enabled.toLowerCase() === "enabled" ? "enabled" : "none";
    const msg = (j.error as { message?: unknown } | undefined)?.message;
    if (j.status === "error" && typeof msg === "string" && /does not support locking/i.test(msg)) return "none";
  }
  return null;
}

/** The first line of `mc ls --versions --recursive --json`: nothing means an empty bucket, null that it could not be listed. */
export function parseHasVersions(text: string): boolean | null {
  if (!(text ?? "").trim()) return false;
  return jsonLines(text).some((j) => j.status === "success") ? true : null;
}

export const CONFIG_DOC_MAX = 64 * 1024;

export interface ExportedConfig {
  policy?: string; // validated JSON text
  lifecycle?: string; // validated JSON text
  tags?: Array<[string, string]>;
}

const TAG_RE = /^[A-Za-z0-9._:/@+ -]{1,128}$/;

function jsonDoc(text: string | undefined): string | undefined {
  const t = (text ?? "").trim();
  if (!t || Buffer.byteLength(t, "utf8") > CONFIG_DOC_MAX) return undefined;
  try {
    const j: unknown = JSON.parse(t);
    return j && typeof j === "object" ? t : undefined;
  } catch {
    return undefined;
  }
}

/** Parse the read-only config export of one bucket. A policy with no statements and an empty lifecycle count as absent. */
export function parseExportedConfig(policy: string | undefined, ilm: string | undefined, tags: string | undefined): ExportedConfig {
  const out: ExportedConfig = {};
  const p = jsonDoc(policy);
  if (p) {
    const stmts = (JSON.parse(p) as { Statement?: unknown }).Statement;
    if (!(Array.isArray(stmts) && stmts.length === 0)) out.policy = p;
  }
  const l = jsonDoc(ilm);
  if (l) {
    const rules = (JSON.parse(l) as { Rules?: unknown }).Rules;
    if (!(Array.isArray(rules) && rules.length === 0)) out.lifecycle = l;
  }
  for (const j of jsonLines(tags ?? "")) {
    const set = (j.tagset ?? j.tags) as Record<string, unknown> | undefined;
    if (!set || typeof set !== "object") continue;
    const pairs: Array<[string, string]> = [];
    for (const [k, v] of Object.entries(set)) if (typeof v === "string" && TAG_RE.test(k) && TAG_RE.test(v)) pairs.push([k, v]);
    if (pairs.length) out.tags = pairs.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  }
  return out;
}

export interface ProbeResult {
  /** The `TUGRA_OBJ_PROBE_END` marker was seen: the output is complete. Absent => treat as truncated (fail closed). */
  complete: boolean;
  /** Marker `TUGRA_OBJ_PROBE v1` seen. */
  protocol: boolean;
  noAgentImage: boolean;
  tool: { present: boolean; version?: string } | null;
  reach: { src?: { ok: boolean; ms: number }; dst?: { ok: boolean; ms: number } };
  srcBuckets: string[];
  dstBuckets: string[];
  dfAvailKb: number | null;
}

export function parseProbe(output: string): ProbeResult {
  const r: ProbeResult = { complete: hasMarker(output, "TUGRA_OBJ_PROBE_END"), protocol: hasMarker(output, "TUGRA_OBJ_PROBE v1"), noAgentImage: false, tool: null, reach: {}, srcBuckets: [], dstBuckets: [], dfAvailKb: null };
  for (const l of lines(output)) {
    const t = l.trim();
    if (t === "TUGRA_OBJ_ERR no-agent-image") r.noAgentImage = true;
    let m = /^TUGRA_OBJ_TOOL mc ([01]) (\S+)$/.exec(t);
    if (m) r.tool = m[1] === "1" ? { present: true, version: m[2] } : { present: false };
    m = /^TUGRA_OBJ_REACH (src|dst) (ok|fail) (-?\d+)$/.exec(t);
    if (m) r.reach[m[1] as "src" | "dst"] = { ok: m[2] === "ok", ms: Math.max(0, Number(m[3])) };
    m = /^TUGRA_OBJ_DF (\d+)$/.exec(t);
    if (m) r.dfAvailKb = Number(m[1]);
  }
  const outs = decodeOutputs(output);
  r.srcBuckets = parseLsBuckets(outs.get("ls_src") ?? "");
  r.dstBuckets = parseLsBuckets(outs.get("ls_dst") ?? "");
  return r;
}

export interface DuBucketResult {
  src: { objects: number; bytes: number } | null;
  dst: { objects: number; bytes: number } | null;
  versioning: "enabled" | "suspended" | "unversioned" | null;
  /** Object lock (WORM retention) on the source bucket; see {@link parseObjectLock}. */
  objectLock: "enabled" | "none" | null;
  /** The same on an existing destination bucket; only asked for when the history is kept. */
  dstObjectLock?: "enabled" | "none" | null;
  /** Whether an existing destination bucket holds any version or delete marker; asked for together with its lock. */
  dstHasVersions?: boolean | null;
  config: ExportedConfig;
}

/** Per-bucket results of a du script, keyed by SOURCE bucket. Only buckets whose `TUGRA_OBJ_DU_BUCKET` marker was seen
 *  are returned (a bucket the script never reached is absent, so the caller leaves its sizes unknown). */
export function parseDuOutput(output: string): Map<string, DuBucketResult> {
  const outs = decodeOutputs(output);
  const res = new Map<string, DuBucketResult>();
  for (const l of lines(output)) {
    const m = /^TUGRA_OBJ_DU_BUCKET (\S+)$/.exec(l.trim());
    if (!m || !BUCKET.test(m[1])) continue;
    const b = m[1];
    res.set(b, {
      src: parseDu(outs.get(`du_src_${b}`) ?? ""),
      dst: parseDu(outs.get(`du_dst_${b}`) ?? ""),
      versioning: parseVersioning(outs.get(`ver_${b}`) ?? ""),
      objectLock: parseObjectLock(outs.get(`lock_${b}`) ?? ""),
      ...(outs.has(`lockd_${b}`) ? { dstObjectLock: parseObjectLock(outs.get(`lockd_${b}`) ?? "") } : {}),
      ...(outs.has(`dstv_${b}`) ? { dstHasVersions: parseHasVersions(outs.get(`dstv_${b}`) ?? "") } : {}),
      config: parseExportedConfig(outs.get(`cfg_policy_${b}`), outs.get(`cfg_ilm_${b}`), outs.get(`cfg_tags_${b}`)),
    });
  }
  return res;
}

/** idx -> container id prefix for every `TUGRA_OBJ_STARTED`, plus the idxs that reported `run-failed`. */
export function parseStarted(output: string): { started: Map<number, string>; failed: Set<number>; complete: boolean; noAgentImage: boolean } {
  const started = new Map<number, string>();
  const failed = new Set<number>();
  let noAgentImage = false;
  for (const l of lines(output)) {
    const t = l.trim();
    let m = /^TUGRA_OBJ_STARTED (\d+) ([0-9a-f]{1,64})$/.exec(t);
    if (m) started.set(Number(m[1]), m[2]);
    m = /^TUGRA_OBJ_ERR (\d+) run-failed$/.exec(t);
    if (m) failed.add(Number(m[1]));
    if (t === "TUGRA_OBJ_ERR no-agent-image") noAgentImage = true;
  }
  return { started, failed, complete: hasMarker(output, "TUGRA_OBJ_START_END"), noAgentImage };
}

export type HelperState = "running" | "exited" | "absent" | "created" | "paused" | "restarting" | "dead" | "removing" | "unknown";

export interface HelperStatus {
  state: HelperState;
  exitCode: number | null;
  errors: number | null;
  doneObjects: number | null;
  doneBytes: number | null;
  /** The last raw mc line, decoded (used ONLY for error classification; never stored). */
  last: string;
}

const STATES = new Set<string>(["running", "exited", "absent", "created", "paused", "restarting", "dead", "removing"]);

/** Per-idx helper status. Returns null when the END marker is missing (the whole output is untrusted: fail closed). */
export function parseStatus(output: string): Map<number, HelperStatus> | null {
  if (!hasMarker(output, "TUGRA_OBJ_STATUS_END")) return null;
  const outs = decodeOutputs(output);
  const res = new Map<number, HelperStatus>();
  const get = (i: number): HelperStatus => {
    let s = res.get(i);
    if (!s) {
      s = { state: "unknown", exitCode: null, errors: null, doneObjects: null, doneBytes: null, last: "" };
      res.set(i, s);
    }
    return s;
  };
  for (const l of lines(output)) {
    const t = l.trim();
    let m = /^TUGRA_OBJ_STATE (\d+) (\S+) (-?\d+)$/.exec(t);
    if (m) {
      const s = get(Number(m[1]));
      s.state = STATES.has(m[2]) ? (m[2] as HelperState) : "unknown";
      s.exitCode = Number(m[3]);
      continue;
    }
    m = /^TUGRA_OBJ_ERRS (\d+) (\d+)$/.exec(t);
    if (m) {
      get(Number(m[1])).errors = Number(m[2]);
      continue;
    }
    m = /^TUGRA_OBJ_PROG (\d+) (\d+) (\d+)$/.exec(t);
    if (m) {
      const s = get(Number(m[1]));
      s.doneObjects = Number(m[2]);
      s.doneBytes = Number(m[3]);
    }
  }
  for (const [i, s] of res) s.last = outs.get(`last_${i}`) ?? "";
  return res;
}

export interface ContentStatus {
  state: HelperState;
  exitCode: number | null;
  /** The running totals; null until the helper printed one. */
  sum: { checked: number; mismatched: number; unread: number; excluded: number } | null;
  /** The end marker's code; null while it has not been printed (still running, or the helper was killed). */
  rc: number | null;
}

/** Per-idx state of the full content check. Null when the END marker is missing (the whole output is untrusted: nothing changes). */
export function parseContentStatus(output: string): Map<number, ContentStatus> | null {
  if (!hasMarker(output, "TUGRA_OBJ_CONTENT_STATUS_END")) return null;
  const res = new Map<number, ContentStatus>();
  const get = (i: number): ContentStatus => {
    let s = res.get(i);
    if (!s) res.set(i, (s = { state: "unknown", exitCode: null, sum: null, rc: null }));
    return s;
  };
  for (const l of lines(output)) {
    const t = l.trim();
    let m = /^TUGRA_OBJ_CONTENT_STATE (\d+) (\S+) (-?\d+)$/.exec(t);
    if (m) {
      const s = get(Number(m[1]));
      s.state = STATES.has(m[2]) ? (m[2] as HelperState) : "unknown";
      s.exitCode = Number(m[3]);
      continue;
    }
    m = /^TUGRA_OBJ_CONTENT_SUM (\d+) (\d+) (\d+) (\d+) (\d+)$/.exec(t);
    if (m) {
      get(Number(m[1])).sum = { checked: Number(m[2]), mismatched: Number(m[3]), unread: Number(m[4]), excluded: Number(m[5]) };
      continue;
    }
    m = /^TUGRA_OBJ_CONTENT_RC (\d+) (\d+)$/.exec(t);
    if (m) get(Number(m[1])).rc = Number(m[2]);
  }
  return res;
}

/**
 * The verdict of a content check whose helper has ended. A difference that was seen is a difference, whatever happened after it. CLEAN needs
 * the end marker, a clean exit, no unread object, and at least one object unless the source bucket is known to be empty.
 */
export function contentVerdict(st: ContentStatus, srcObjects: number | null): "CLEAN" | "DIFFERS" | "FAILED" {
  if (st.sum && st.sum.mismatched > 0) return "DIFFERS";
  if (!st.sum || st.rc !== 0 || st.exitCode !== 0 || st.sum.unread > 0) return "FAILED";
  if (st.sum.checked + st.sum.excluded === 0 && srcObjects !== 0) return "FAILED";
  return "CLEAN";
}

/** What the version by version copy itself reports (`TUGRA_VER <code>` in its last line). */
const HISTORY_ERRORS = ["history-differs", "history-failed", "dst-no-lock", "lock-not-carried", "lock-expired", "history-marker"] as const;
export type HistoryErrorCode = (typeof HISTORY_ERRORS)[number];

/**
 * A FIXED classification of a failed mirror (never mc's text: it carries object keys, which are customer data). The code
 * set is closed; anything unrecognised is `mirror-failed`.
 */
export type ObjErrorCode = "access-denied" | "no-such-bucket" | "unreachable" | "signature" | "quota" | "timeout" | "run-failed" | "mirror-failed" | "mirror-errors" | "helper-missing" | "agent-offline" | HistoryErrorCode;

export function classifyMirrorError(text: string): ObjErrorCode {
  const t = (text ?? "").toLowerCase();
  const own = /tugra_ver ([a-z-]+)/.exec(t);
  if (own) return HISTORY_ERRORS.find((c) => c === own[1]) ?? "history-failed";
  if (/access ?denied|forbidden|not authorized|invalidaccesskeyid/.test(t)) return "access-denied";
  if (/signaturedoesnotmatch|signature we calculated/.test(t)) return "signature";
  if (/nosuchbucket|bucket does not exist|specified bucket/.test(t)) return "no-such-bucket";
  if (/connection refused|no such host|dial tcp|i\/o timeout|network is unreachable|eof|tls:|x509/.test(t)) return "unreachable";
  if (/quota|no space left|insufficient/.test(t)) return "quota";
  if (/timeout|deadline exceeded/.test(t)) return "timeout";
  return "mirror-failed";
}

export interface DiffCounts {
  bucket: string;
  missing: number;
  differ: number;
  extra: number;
  errors: number;
  rc: number;
}

/** `TUGRA_OBJ_DIFF <bucket> <missing> <differ> <extra> <errors> <rc>` per bucket; complete only with the END marker. */
export function parseDiff(output: string): {
  rows: Map<string, DiffCounts>;
  complete: boolean;
  du: Map<string, { src: ReturnType<typeof parseDu>; dst: ReturnType<typeof parseDu> }>;
  /** The content check per bucket: `TUGRA_OBJ_SAMPLE <bucket> <checked> <mismatched> <errors>`. */
  samples: Map<string, { checked: number; mismatched: number; errors: number }>;
} {
  const rows = new Map<string, DiffCounts>();
  const samples = new Map<string, { checked: number; mismatched: number; errors: number }>();
  for (const l of lines(output)) {
    const m = /^TUGRA_OBJ_DIFF (\S+) (\d+) (\d+) (\d+) (\d+) (\d+)$/.exec(l.trim());
    if (m && BUCKET.test(m[1])) rows.set(m[1], { bucket: m[1], missing: Number(m[2]), differ: Number(m[3]), extra: Number(m[4]), errors: Number(m[5]), rc: Number(m[6]) });
    const smp = /^TUGRA_OBJ_SAMPLE (\S+) (\d+) (\d+) (\d+)$/.exec(l.trim());
    if (smp && BUCKET.test(smp[1])) samples.set(smp[1], { checked: Number(smp[2]), mismatched: Number(smp[3]), errors: Number(smp[4]) });
  }
  const outs = decodeOutputs(output);
  const du = new Map<string, { src: ReturnType<typeof parseDu>; dst: ReturnType<typeof parseDu> }>();
  for (const b of rows.keys()) du.set(b, { src: parseDu(outs.get(`du_src_${b}`) ?? ""), dst: parseDu(outs.get(`du_dst_${b}`) ?? "") });
  return { rows, complete: hasMarker(output, "TUGRA_OBJ_DIFF_END"), du, samples };
}

/** `TUGRA_OBJ_CFG <bucket> <policy|ilm|tag> <ok|fail>`; complete only with the END marker. */
export function parseCfgResults(output: string): { results: Array<{ bucket: string; kind: "policy" | "ilm" | "tag"; ok: boolean }>; complete: boolean } {
  const results: Array<{ bucket: string; kind: "policy" | "ilm" | "tag"; ok: boolean }> = [];
  for (const l of lines(output)) {
    const m = /^TUGRA_OBJ_CFG (\S+) (policy|ilm|tag) (ok|fail)$/.exec(l.trim());
    if (m && BUCKET.test(m[1])) results.push({ bucket: m[1], kind: m[2] as "policy" | "ilm" | "tag", ok: m[3] === "ok" });
  }
  return { results, complete: hasMarker(output, "TUGRA_OBJ_CFG_END") };
}

export interface IamResult {
  /** The `TUGRA_OBJ_IAM_END` marker was seen. */
  complete: boolean;
  applied: boolean;
  /** The first error the script reported, "incomplete" for output that says neither what it found nor why not, else null. */
  error: ObjectIamError | null;
  /** Null unless every kind reported its count: a partial list is never shown as the whole. */
  kinds: ObjectIamKinds | null;
  skippedServiceAccounts: number;
  /** Digest of the names that exist on the destination, handed back to a move that may overwrite them. */
  seen: string | null;
}

/** A user, group or policy name for display: no control characters, bounded. */
const iamName = (b64: string): string => Buffer.from(b64, "base64").toString("utf8").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 256);

export function parseIam(output: string): IamResult {
  const complete = hasMarker(output, "TUGRA_OBJ_IAM_END");
  let error: ObjectIamError | null = null;
  let applied = false;
  let skippedServiceAccounts = 0;
  let seen: string | null = null;
  const counts = new Map<ObjectIamKind, { total: number; conflicts: number }>();
  const names = new Map<ObjectIamKind, Array<{ name: string; exists: boolean }>>();
  const kind = (k: string): ObjectIamKind | null => ((IAM_KINDS as readonly string[]).includes(k) ? (k as ObjectIamKind) : null);
  for (const l of lines(output)) {
    const t = l.trim();
    if (t === "TUGRA_OBJ_IAM_APPLIED") applied = true;
    if (t === "TUGRA_OBJ_ERR no-agent-image") error ??= "no-agent-image";
    let m = /^TUGRA_OBJ_IAM_ERR (\S+)$/.exec(t);
    if (m) error ??= (IAM_ERRORS as readonly string[]).includes(m[1]) ? (m[1] as ObjectIamError) : "helper";
    m = /^TUGRA_OBJ_IAM_COUNT (\S+) (\d+) (\d+)$/.exec(t);
    if (m && kind(m[1])) counts.set(kind(m[1])!, { total: Number(m[2]), conflicts: Number(m[3]) });
    m = /^TUGRA_OBJ_IAM_NAME (\S+) ([01]) (\S+)$/.exec(t);
    if (m && kind(m[1]) && B64.test(m[3])) names.set(kind(m[1])!, [...(names.get(kind(m[1])!) ?? []), { name: iamName(m[3]), exists: m[2] === "1" }]);
    m = /^TUGRA_OBJ_IAM_SKIPPED (\d+)$/.exec(t);
    if (m) skippedServiceAccounts = Number(m[1]);
    m = /^TUGRA_OBJ_IAM_SEEN ([a-f0-9]{64})$/.exec(t);
    if (m) seen = m[1];
  }
  const whole = IAM_KINDS.every((k) => counts.has(k));
  const kinds = whole ? (Object.fromEntries(IAM_KINDS.map((k) => [k, { ...counts.get(k)!, names: names.get(k) ?? [] }])) as ObjectIamKinds) : null;
  if (!error && (!complete || !kinds)) error = "incomplete";
  return { complete, applied: applied && complete && !error, error, kinds, skippedServiceAccounts, seen };
}
