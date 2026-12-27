import { createHash, randomBytes } from "node:crypto";
import type { EndReason, RunResult } from "./dto";

/**
 * A run split into parts: every part is an ordinary run of the same image and command with one more word at the end. The runner in the
 * image reads that word, cuts the list of test files the same way in every part, runs its own share and prints what it ran as its last
 * lines. The hub believes the whole only when the parts together ran every file exactly once.
 */
export const SHARD_WORD = "--tugra-shard=";
/** The agent takes a command of 16 KiB; this much of it is used, the rest is room for how it is written down. */
const COMMAND_MAX_BYTES = 16_000;
/** What a file that was never timed counts for while there is nothing to compare it with. */
const UNKNOWN_MS = 1000;
const PATH_MAX = 300;
const OUTPUT_MAX = 60_000;
const SHORT_TAIL = 2_000;

/** What the extra word says: part `i` of `n`, the mark its report must carry, and how long each file took before (`d`: any other file). */
export interface ShardWord {
  i: number;
  n: number;
  k: string;
  d: number;
  w: Record<string, number>;
}
export type FileTime = [path: string, ms: number];
export interface ShardReport {
  /** How many test files there are in all parts together. */
  total: number;
  /** sha256 of all their paths, sorted and joined with a line end. */
  set: string;
  /** What this part ran. */
  files: FileTime[];
}

const jsonBytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v));

/** The command of each part. All parts get the same times, so all of them cut the same way. */
export function shardCommands(command: string[], n: number, times: FileTime[]): string[][] {
  const sorted = times.map(([, ms]) => ms).sort((a, b) => a - b);
  const d = sorted.length ? Math.max(1, Math.round(sorted[Math.floor(sorted.length / 2)])) : UNKNOWN_MS;
  const word = (i: number, k: string, w: Record<string, number>): string => SHARD_WORD + JSON.stringify({ i, n, k, d, w } satisfies ShardWord);
  const mark = (): string => randomBytes(12).toString("hex");
  // The heaviest files matter most for an even cut; the rest counts as a usual one.
  let size = jsonBytes([...command, word(n - 1, mark(), {})]);
  const heavy: FileTime[] = [];
  for (const [path, ms] of times.filter(([, t]) => t > d).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
    // what the entry adds: it is written inside a word that is itself written as JSON
    size += jsonBytes(`${JSON.stringify(path)}:${ms},`) - 2;
    if (size > COMMAND_MAX_BYTES) break;
    heavy.push([path, ms]);
  }
  const w = Object.fromEntries(heavy);
  return Array.from({ length: n }, (_, i) => [...command, word(i, mark(), w)]);
}

/** The extra word of a part's command; null when it has none that can be read. */
export function shardWordOf(command: string[]): ShardWord | null {
  const last = command[command.length - 1] ?? "";
  if (!last.startsWith(SHARD_WORD)) return null;
  try {
    return JSON.parse(last.slice(SHARD_WORD.length)) as ShardWord;
  } catch {
    return null;
  }
}

/**
 * The report a part printed as its very last lines; null when it is not there, not whole, or not this part's:
 *
 *     TUGRA_SHARD v=1 k=<mark> i=0 n=4 total=974 ran=243 set=<sha256>
 *     TUGRA_SHARD_FILE <ms> <path>
 */
export function readShardReport(raw: string, part: Pick<ShardWord, "i" | "n" | "k">): ShardReport | null {
  const lines = raw.split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  let at = lines.length - 1;
  while (at >= 0 && !lines[at].startsWith("TUGRA_SHARD v=1 ")) at--;
  const head = at < 0 ? null : /^TUGRA_SHARD v=1 k=(\S+) i=(\d{1,3}) n=(\d{1,3}) total=(\d{1,7}) ran=(\d{1,7}) set=([0-9a-f]{64})$/.exec(lines[at]);
  if (!head || head[1] !== part.k || Number(head[2]) !== part.i || Number(head[3]) !== part.n) return null;
  const rest = lines.slice(at + 1);
  if (rest.length !== Number(head[5])) return null;
  const files: FileTime[] = [];
  for (const line of rest) {
    const m = /^TUGRA_SHARD_FILE (\d{1,10}) (.+)$/.exec(line);
    // eslint-disable-next-line no-control-regex
    if (!m || m[2].length > PATH_MAX || /[\u0000-\u001f\u007f-\u009f]/.test(m[2])) return null;
    files.push([m[2], Number(m[1])]);
  }
  return { total: Number(head[4]), set: head[6], files };
}

/** One value for a list of files, whatever order they come in. */
export const filesDigest = (paths: string[]): string => createHash("sha256").update([...paths].sort().join("\n")).digest("hex");

/** Did the parts together run every test file exactly once? */
export function coversAll(reports: (ShardReport | null)[], n: number): boolean {
  if (reports.length !== n || !reports.every((r): r is ShardReport => r !== null)) return false;
  const [first] = reports;
  if (!first || first.total <= 0 || reports.some((r) => r.total !== first.total || r.set !== first.set)) return false;
  const paths = reports.flatMap((r) => r.files.map(([path]) => path));
  return new Set(paths).size === paths.length && paths.length === first.total && filesDigest(paths) === first.set;
}

export interface EndedPart {
  shardIndex: number | null;
  result: string | null;
  reason: string | null;
  exitCode: number | null;
  output: string | null;
  cpuMs: bigint | null;
  memPeakBytes: bigint | null;
  revisionMatch: boolean | null;
  endedAt: Date | null;
  shardReport: unknown;
}
export interface Whole {
  result: RunResult;
  reason: EndReason | null;
  exitCode: number | null;
  output: string | null;
  cpuMs: bigint | null;
  memPeakBytes: bigint | null;
  revisionMatch: boolean | null;
  endedAt: Date;
}

/** The first of these that any part ended with is what the whole ended with. */
const WORST_FIRST: RunResult[] = ["FAILED", "TIMED_OUT", "CANCELLED", "ERROR"];

/** The verdict on a split run whose parts all have theirs (`parts` in the order of their number). It passes only when every part did and nothing was left out. */
export function mergeParts(parts: EndedPart[], n: number): Whole {
  let result = WORST_FIRST.find((r) => parts.some((p) => p.result === r)) ?? "PASSED";
  const deciding = parts.filter((p) => p.result === result);
  let reason = (result === "PASSED" ? null : (deciding[0]?.reason ?? null)) as EndReason | null;
  if (result === "PASSED" && !(parts.every((p, i) => p.result === "PASSED" && p.shardIndex === i) && coversAll(parts.map((p) => p.shardReport as ShardReport | null), n))) {
    result = "ERROR";
    reason = "shard_mismatch";
  }
  const cpu = parts.flatMap((p) => (p.cpuMs === null ? [] : [p.cpuMs]));
  const mem = parts.flatMap((p) => (p.memPeakBytes === null ? [] : [p.memPeakBytes]));
  const ends = parts.flatMap((p) => (p.endedAt ? [p.endedAt.getTime()] : []));
  return {
    result,
    reason,
    exitCode: [...deciding, ...parts].find((p) => p.exitCode)?.exitCode ?? (parts.length > 0 && parts.every((p) => p.exitCode === 0) ? 0 : null),
    output: mergeOutput(parts, n),
    cpuMs: cpu.length ? cpu.reduce((a, b) => a + b, 0n) : null,
    memPeakBytes: mem.length ? mem.reduce((a, b) => (b > a ? b : a)) : null,
    revisionMatch: parts.some((p) => p.revisionMatch === false) ? false : parts.length > 0 && parts.every((p) => p.revisionMatch) ? true : null,
    endedAt: ends.length ? new Date(Math.max(...ends)) : new Date(),
  };
}

/** The end of what the parts that did not pass printed, or a little of each when all did. */
function mergeOutput(parts: EndedPart[], n: number): string | null {
  const bad = parts.filter((p) => p.result !== "PASSED");
  const shown = bad.length ? bad : parts;
  if (!shown.length) return null;
  const share = Math.floor(OUTPUT_MAX / shown.length);
  return shown
    .map((p) => {
      const title = `--- part ${(p.shardIndex ?? 0) + 1} of ${n}: ${p.result}${p.reason ? ` (${p.reason})` : ""} ---\n`;
      // the report is for the hub; people came for what the tests printed before it
      const text = (p.output ?? "").replace(/^TUGRA_SHARD(_FILE)? .*\n?/gm, "").trimEnd();
      return title + tailOf(text, bad.length ? share - title.length - 1 : SHORT_TAIL);
    })
    .join("\n");
}

/** The last whole lines that fit. */
function tailOf(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const nl = cut.indexOf("\n");
  return nl >= 0 ? cut.slice(nl + 1) : cut.replace(/^[\udc00-\udfff]/, "");
}
