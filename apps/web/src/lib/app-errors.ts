/** Errors of apps, grouped (the hub's /errors). The shapes mirror hub-api/src/errors/dto.ts. */
export const ERROR_STATUSES = ["open", "resolved", "ignored"] as const;
export type ErrorStatus = (typeof ERROR_STATUSES)[number];
/** What is announced about an error. */
export const ERROR_ALERTS = ["new", "returned", "rising"] as const;
export type ErrorAlertReason = (typeof ERROR_ALERTS)[number];
export type ErrorKind = "error" | "crash" | "freeze";
export type ErrorSourceState = "off" | "waiting" | "ok" | "empty" | "stale" | "failing";
export type ErrorSourceFailure = "config" | "auth" | "permission" | "disabled" | "notFound" | "quota" | "network" | "format";

export type ErrorSource = {
  id: string;
  kind: string;
  name: string;
  teamId: string | null;
  /** The app of this hub that sends its errors itself; null for a connected service. */
  appId: string | null;
  app: string | null;
  enabled: boolean;
  allowedKeys: string[];
  retentionDays: number;
  state: ErrorSourceState;
  failure: ErrorSourceFailure | null;
  lastEventAt: string | null;
  syncedAt: string | null;
  nextAt: string | null;
  dropped: number;
  open: number;
  alertOn: ErrorAlertReason[];
  /** Who else is told while nobody takes an error. */
  escalation: { channelId: string; afterMin: number }[];
  createdAt: string;
};
export type ConnectErrorSource = { teamId: string; kind: "crashlytics"; name: string; app: string; key: string };
export type UpdateErrorSource = { name?: string; key?: string; enabled?: boolean; allowedKeys?: string[]; retentionDays?: number; alertOn?: ErrorAlertReason[]; escalation?: { channelId: string; afterMin: number }[] };

export type ErrorGroup = {
  id: string;
  sourceId: string;
  sourceName: string;
  appId: string | null;
  kind: ErrorKind;
  service: string;
  title: string;
  detail: string;
  culprit: string;
  status: ErrorStatus;
  count: number;
  firstAt: string;
  lastAt: string;
  firstRelease: string | null;
  lastRelease: string | null;
  returnedAt: string | null;
  /** When somebody took it. */
  acknowledgedAt: string | null;
  /** The last 14 days, today last. */
  trend: number[];
};
export type ErrorGroupList = { groups: ErrorGroup[]; next: string | null };
export type ErrorSort = "last" | "first" | "count";
export type ErrorQuery = { teamId?: string; sourceId?: string; status?: ErrorStatus; q?: string; sort?: ErrorSort; after?: string };

export type ErrorFrame = { fn: string; file: string; line?: number; app: boolean };
export type ErrorSample = {
  at: number;
  kind: ErrorKind;
  release: string | null;
  commit: string | null;
  thrown: { type: string; message: string; frames: ErrorFrame[] }[];
  context: Record<string, string>;
  keys: Record<string, string>;
  steps: { at: number; name: string }[];
  person: string | null;
  trace: string | null;
};
type Brought = { commit: string; deploymentId: string | null; at: string | null } | null;
export type ErrorGroupDetail = ErrorGroup & {
  resolvedAt: string | null;
  resolvedIn: string | null;
  link: string | null;
  /** Null when there was nothing to tell. */
  alert: { reason: ErrorAlertReason; startedAt: string; announcedAt: string | null; told: number; waitsUntil: string | null; acknowledgedBy: string | null; escalated: number } | null;
  first: Brought;
  last: Brought;
  days: { day: string; count: number; people: number }[];
  samples: ErrorSample[];
};

export const STATUS_COLOR: Record<ErrorStatus, string> = { open: "var(--c-r)", resolved: "var(--c-g)", ignored: "var(--c-tx3)" };
export const STATE_COLOR: Record<ErrorSourceState, string> = { off: "var(--c-tx3)", waiting: "var(--c-lapis)", ok: "var(--c-g)", empty: "var(--c-g)", stale: "var(--c-am)", failing: "var(--c-r)" };

const DAY_MS = 86_400_000;
export type DayCount = { day: string; count: number; people: number };
/** The last `n` days, today last, also those without an error. Days are UTC, as the hub counts them. */
export function lastDays(days: readonly DayCount[], n: number, now = Date.now()): DayCount[] {
  const known = new Map(days.map((d) => [d.day, d]));
  return Array.from({ length: n }, (_, i) => {
    const day = new Date(now - (n - 1 - i) * DAY_MS).toISOString().slice(0, 10);
    return known.get(day) ?? { day, count: 0, people: 0 };
  });
}

/** Names from what somebody typed, one per line or with commas. */
export const namesOf = (text: string): string[] => [...new Set(text.split(/[\s,]+/).filter(Boolean))];
/** The same rule as the hub's: letters, digits, dots, colons and dashes. */
export const wrongName = (names: readonly string[]): string | null => names.find((n) => !/^[\w.:-]{1,100}$/.test(n)) ?? null;

/** A stack trace as text, to be copied into an issue. */
export const stackText = (s: ErrorSample): string =>
  s.thrown
    .map((x, i) => `${i ? "Caused by: " : ""}${[x.type, x.message].filter(Boolean).join(": ")}${x.frames.map((f) => `\n    at ${f.fn || "?"}${f.file ? ` (${f.file}${f.line === undefined ? "" : `:${f.line}`})` : ""}`).join("")}`)
    .join("\n");

/** The service account key is a JSON file with these; whether it works, the service says. */
export function looksLikeKey(text: string): boolean {
  try {
    const v = JSON.parse(text) as Record<string, unknown> | null;
    return !!v && typeof v === "object" && typeof v.client_email === "string" && typeof v.private_key === "string";
  } catch {
    return false;
  }
}
export const FIREBASE_APP_ID = /^\d{1,3}:\d{1,20}:(?:android|ios|web):[0-9a-f]{6,64}$/;
