import { z } from "zod";
import type { Deployment } from "@prisma/client";
import { LOG_STORE_RETAIN_DAYS } from "@tugra/shared";
import { visible } from "./deployment-failure";
import { LOG_CONTEXT_LINES } from "./log-history";
import { deploymentAt, deploymentEnd, type LogSegment, type SegmentRow } from "./log-segments";

/**
 * A search over everything an app logged: what its containers wrote (stored on its server) and what its deployments' builds wrote (stored
 * with each deployment), put in time order under the deployment each line belongs to. Pure: the reads and the masking are done before.
 */

export const LOG_SOURCES = ["run", "build"] as const;
export type LogSource = (typeof LOG_SOURCES)[number];

const LogLineSchema = z.object({
  /** Its place in the deployment's log as this caller sees it, from 1: what the context route takes. */
  line: z.number().int(),
  text: z.string(),
});
export type BuildLine = z.infer<typeof LogLineSchema>;

export const LogSearchSchema = z.object({
  /** The matching lines the app's containers wrote, `<time> <stream> <message>` each, newest last. */
  output: z.string(),
  /** The server keeps lines of this app. */
  stored: z.boolean(),
  /** More lines matched than were returned: these are the newest ones. */
  more: z.boolean(),
  /** The server could not be asked: only build lines are here. */
  offline: z.boolean(),
  /** The containers the server keeps lines of (`_` is the app's own). */
  containers: z.array(z.string()),
  /** Set when the search reaches back further than what is kept: the first moment kept, and whether older lines are known to be removed. */
  keptFrom: z.object({ at: z.string().datetime(), removed: z.boolean() }).nullable(),
  /** Every matching line in time order, by deployment: `build` its build lines, then the next `run` lines of `output`. `deploymentId` null:
   *  written before the first deployment known. */
  sections: z.array(z.object({ deploymentId: z.string().nullable(), build: z.array(LogLineSchema), run: z.number().int() })),
  /** The deployments the sections name. */
  deployments: z.array(
    z.object({
      id: z.string(),
      status: z.enum(["QUEUED", "RUNNING", "SUCCESS", "FAILED", "CANCELLED"]),
      kind: z.string(),
      commitSha: z.string().nullable(),
      commitMessage: z.string().nullable(),
      at: z.string().datetime(),
    }),
  ),
});
export type LogSearch = z.infer<typeof LogSearchSchema>;

export const LogContextSchema = z.object({
  /** The lines around the asked one, oldest first. */
  lines: z.array(z.string()),
  /** Which of them it is; null = it is not among them. */
  match: z.number().int().nullable(),
});
export type LogContext = z.infer<typeof LogContextSchema>;

/** What the deploy script writes for the hub, not for a reader. */
const INTERNAL = /^(?:TUGRA_[A-Z0-9_]+[=:].*|[0-9a-f]{64})$/;

/** The readable lines of a deployment's log (already masked for its reader), each with its place in it. */
export function buildLines(log: string): BuildLine[] {
  return log
    .split("\n")
    .map((l, i) => ({ line: i + 1, text: visible(l) }))
    .filter((l) => l.text.trim() !== "" && !INTERNAL.test(l.text.trim()));
}

/** The matching lines of several builds, the newest `limit` over all of them. `logs`: newest deployment first. */
export function searchBuilds(logs: readonly { id: string; log: string }[], text: string, limit: number): { found: Map<string, BuildLine[]>; more: boolean } {
  const found = new Map<string, BuildLine[]>();
  let left = limit;
  let more = false;
  for (const { id, log } of logs) {
    const hits = buildLines(log).filter((l) => l.text.includes(text));
    if (hits.length > left) more = true;
    const kept = left > 0 ? hits.slice(-left) : [];
    left -= kept.length;
    if (kept.length) found.set(id, kept);
  }
  return { found, more };
}

export function buildContext(log: string, line: number): LogContext {
  const lines = buildLines(log);
  const at = lines.findIndex((l) => l.line === line);
  if (at < 0) return { lines: [], match: null };
  const from = Math.max(0, at - LOG_CONTEXT_LINES);
  return { lines: lines.slice(from, at + LOG_CONTEXT_LINES + 1).map((l) => l.text), match: at - from };
}

type SearchRow = SegmentRow & Pick<Deployment, "commitSha" | "commitMessage">;

/** When a deployment's build was over, which is where its lines stand among the running ones. */
const buildAt = (d: SegmentRow, now: Date): string => new Date(d.buildFinishedAt?.getTime() ?? deploymentEnd(d, now)).toISOString();

/** Every line under its deployment, in time order. `run`: the stored lines, oldest first. */
export function logSections(run: readonly string[], builds: ReadonlyMap<string, BuildLine[]>, rows: readonly SegmentRow[], segments: readonly LogSegment[], now: Date): LogSearch["sections"] {
  const out: LogSearch["sections"] = [];
  const waiting = rows
    .filter((d) => builds.has(d.id))
    .map((d) => ({ id: d.id, at: buildAt(d, now), lines: builds.get(d.id)! }))
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const flush = (until: string | null) => {
    while (waiting.length && (until === null || waiting[0]!.at <= until)) {
      const b = waiting.shift()!;
      out.push({ deploymentId: b.id, build: b.lines, run: 0 });
    }
  };
  for (const l of run) {
    const time = l.slice(0, l.indexOf(" "));
    flush(time);
    const id = deploymentAt(segments, time);
    const last = out.at(-1);
    if (last && last.deploymentId === id) last.run++;
    else out.push({ deploymentId: id, build: [], run: 1 });
  }
  flush(null);
  return out;
}

/** Whether a search from `since` reaches back further than the server keeps lines. */
export function keptFrom(since: string, oldestDay: string | null, rows: readonly SegmentRow[], now: Date): LogSearch["keptFrom"] {
  const day = (d: string) => `${d}T00:00:00.000Z`;
  const cutoff = day(new Date(now.getTime() - LOG_STORE_RETAIN_DAYS * 86400_000).toISOString().slice(0, 10));
  const oldest = oldestDay ? day(oldestDay) : null;
  if (since < cutoff) return { at: oldest && oldest > cutoff ? oldest : cutoff, removed: true };
  // the app was already running before the oldest day kept: its older lines went over the size cap, or it wrote none
  if (oldest && since < oldest && rows.some((d) => d.status === "SUCCESS" && deploymentEnd(d, now) < Date.parse(oldest))) return { at: oldest, removed: false };
  return null;
}

export function searchedDeployments(sections: LogSearch["sections"], rows: readonly SearchRow[], now: Date): LogSearch["deployments"] {
  const named = new Set(sections.map((s) => s.deploymentId));
  return rows
    .filter((d) => named.has(d.id))
    .map((d) => ({ id: d.id, status: d.status, kind: d.kind, commitSha: d.commitSha, commitMessage: d.commitMessage, at: new Date(deploymentEnd(d, now)).toISOString() }));
}
