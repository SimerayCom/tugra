import type { AuditEntry } from "./types";

export interface AuditDetail {
  /** The API token it was done with: its name and how it begins. */
  token: string | null;
  /** Values that were returned (how many, the hub does not say which). */
  names: number | null;
  /** What was refused and how often, the most frequent first. */
  attempts: { what: string; count: number }[];
}

/** What the audit page shows under an entry that counts (a secret read, refused attempts), or null. The hub's meta is not trusted to have a shape. */
export function auditDetail(e: AuditEntry): AuditDetail | null {
  if (e.action !== "api_token.denied" && !e.action.startsWith("secret.read.")) return null;
  const m = (e.meta && typeof e.meta === "object" ? e.meta : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" && v ? v : null);
  const tried = m.attempts && typeof m.attempts === "object" ? Object.entries(m.attempts as Record<string, unknown>) : [];
  const prefix = text(m.tokenPrefix);
  return {
    token: [text(m.tokenName), prefix && `${prefix}…`].filter(Boolean).join(" · ") || null,
    names: typeof m.names === "number" ? m.names : null,
    attempts: tried.filter((t): t is [string, number] => typeof t[1] === "number").map(([what, count]) => ({ what, count })).sort((a, b) => b.count - a.count || a.what.localeCompare(b.what)),
  };
}

/** Free-text filter over actor / action / target (case-insensitive). */
export function filterAudit(entries: AuditEntry[], q: string): AuditEntry[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return entries;
  return entries.filter((e) =>
    `${e.actor} ${e.action} ${e.target ?? ""}`.toLowerCase().includes(needle),
  );
}

function csvCell(v: string): string {
  // RFC-4180-ish: quote when the value has a comma, quote, or newline; escape quotes.
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

/** Serialize audit rows to a CSV string (header + one row per entry). */
export function auditToCsv(entries: AuditEntry[]): string {
  const header = ["Time", "Actor", "Action", "Target", "Count", "Last time"];
  const rows = entries.map((e) =>
    [e.createdAt, e.actor, e.action, e.target ?? "", String(e.count ?? 1), e.lastAt ?? ""].map(csvCell).join(","),
  );
  return [header.join(","), ...rows].join("\n");
}
