import type { LogSearch, LogSearchDeployment } from "./types";

/** The log search of an app: how its answer becomes rows on the screen and the file a person downloads. */

/** The windows offered (hours back from now); the server keeps 7 days. */
export const LOG_WINDOWS = [1, 6, 24, 72, 168] as const;
export const LOG_KEEP_DAYS = 7;
export const LOG_KEEP_MB = 200;
/** Lines asked for by a search, and by the first look before one. */
export const LOG_SEARCH_LIMIT = 1000;
export const LOG_RECENT_LIMIT = 100;
/** How the hub calls the app's own container next to its compose members. */
export const OWN_CONTAINER = "_";

export interface LogFilters {
  q: string;
  hours: number;
  run: boolean;
  build: boolean;
  /** "" = all deployments. */
  deployment: string;
  /** "" = all containers. */
  container: string;
}
export const NO_FILTERS: LogFilters = { q: "", hours: 24, run: true, build: true, deployment: "", container: "" };

/** How many filters next to the text differ from the start (the number on the phone's Filters button). */
export function changedFilters(f: LogFilters): number {
  return [!f.deployment && f.hours !== NO_FILTERS.hours, !f.run || !f.build, f.deployment !== "", f.run && f.container !== ""].filter(Boolean).length;
}

/** What to ask the hub. One deployment is searched over all of its time, so the window does not apply to it. */
export function logSearchParams(f: LogFilters, limit: number, now: number) {
  return {
    q: f.q.trim() || undefined,
    since: f.deployment ? undefined : new Date(now - f.hours * 3600_000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    source: [f.run && "run", f.build && "build"].filter(Boolean).join(","),
    deployment: f.deployment || undefined,
    container: (f.run && f.container) || undefined,
    limit,
    mask: 1,
  };
}

export type LogRow =
  | { kind: "run"; key: string; /** The line as stored: what a download holds. */ raw: string; time: string | null; text: string }
  | { kind: "build"; key: string; raw: string; line: number };
export interface LogSection {
  key: string;
  /** null = written before the first deployment known. */
  deployment: LogSearchDeployment | null;
  rows: LogRow[];
}

const STORED = /^(\d{4}-\d{2}-\d{2}T\S+Z) (\S+) (.*)$/s;

export function logSections(r: LogSearch): LogSection[] {
  const lines = r.output ? r.output.replace(/\n$/, "").split("\n") : [];
  const by = new Map(r.deployments.map((d) => [d.id, d]));
  let at = 0;
  return r.sections.map((s, i) => {
    const run = lines.slice(at, at + s.run).map((raw, j): LogRow => {
      const m = STORED.exec(raw);
      return { kind: "run", key: `r${at + j}`, raw, time: m?.[1] ?? null, text: m?.[3] ?? raw };
    });
    at += s.run;
    const build = s.build.map((b): LogRow => ({ kind: "build", key: `b${b.line}`, raw: b.text, line: b.line }));
    return { key: `${i}-${s.deploymentId ?? ""}`, deployment: (s.deploymentId && by.get(s.deploymentId)) || null, rows: [...build, ...run] };
  });
}

/** What a deployment is called in the results: its commit, else the end of its own id. */
export const deploymentName = (d: { id: string; commitSha: string | null }): string => (d.commitSha ? d.commitSha.slice(0, 7) : d.id.slice(-7));

/** The file: every line exactly as shown on the screen, under a heading per deployment. */
export function logFileText(sections: readonly LogSection[], heading: (d: LogSearchDeployment | null) => string): string {
  return sections.map((s) => `=== ${heading(s.deployment)} ===\n${s.rows.map((r) => `${r.raw}\n`).join("")}`).join("\n");
}

export function logFileName(app: string, now: Date): string {
  const safe = app.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|-+$/g, "").slice(0, 60) || "app";
  return `${safe}-logs-${now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}.txt`;
}

/** `text` cut into parts, the matching ones marked (the search is literal, as on the hub). */
export function markMatches(text: string, q: string): { text: string; hit: boolean }[] {
  if (!q) return [{ text, hit: false }];
  return text.split(q).flatMap((part, i) => [...(i ? [{ text: q, hit: true }] : []), ...(part ? [{ text: part, hit: false }] : [])]);
}
