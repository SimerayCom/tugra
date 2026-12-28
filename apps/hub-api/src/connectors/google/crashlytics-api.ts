/**
 * Everything that is known of the Crashlytics REST API, which is an alpha: v1alpha as described on 18 Dec 2026. When Google changes it, this
 * is the file to change. Nothing here is trusted to be there: every field may be missing, of another type, or new.
 */
export const API = {
  base: "https://firebasecrashlytics.googleapis.com",
  token: "https://oauth2.googleapis.com/token",
  scope: "https://www.googleapis.com/auth/firebase",
  /** What it still knows. */
  historyDays: 90,
  issuesPerPage: 100,
  /** 100 are allowed, but one event can be large. */
  eventsPerRequest: 10,
} as const;

/** The app id of Firebase holds the number of the project: `1:<project>:android:<app>`. */
export const APP_ID = /^\d{1,3}:(\d{1,20}):(?:android|ios|web):[0-9a-f]{6,64}$/;

/** The issues that had events in the time, those with the most events first, with the numbers of each day. */
export function topIssuesPath(app: string, from: number, to: number, pageToken: string | null): string {
  const q = new URLSearchParams({
    pageSize: String(API.issuesPerPage),
    granularity: "TIME_GRANULARITY_DAY",
    "filter.interval.startTime": new Date(from).toISOString(),
    "filter.interval.endTime": new Date(to).toISOString(),
  });
  // without it only the open ones are given, and one that was closed there would look as if it had stopped
  for (const state of ["OPEN", "CLOSED", "MUTED"]) q.append("filter.issue.states", state);
  if (pageToken) q.set("pageToken", pageToken);
  return `/v1alpha/${parent(app)}/reports/topIssues?${q}`;
}
export function eventsPath(app: string, names: readonly string[]): string {
  const q = new URLSearchParams();
  for (const name of names) q.append("names", name);
  return `/v1alpha/${parent(app)}/events:batchGet?${q}`;
}
export const parent = (app: string): string => `projects/${APP_ID.exec(app)?.[1] ?? "-"}/apps/${app}`;
/** The name of an event is put into a request, so it must look like one. */
export const EVENT_NAME = /^projects\/[\w.:-]{1,100}\/apps\/[\w.:-]{1,100}\/events\/[\w.:-]{1,200}$/;

// ---- reading what came ----

export type Obj = Record<string, unknown>;
export const obj = (v: unknown): Obj => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
/** A list, also when it comes inside an object under its own name. */
export const list = (v: unknown, name: string): Obj[] => (Array.isArray(v) ? v : Array.isArray(obj(v)[name]) ? (obj(v)[name] as unknown[]) : []).map(obj);
export const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
/** Large numbers come as text. */
export function count(v: unknown): number {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
export function time(v: unknown): number | null {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) && t > 0 ? t : null;
}
